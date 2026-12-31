/**
 * CameraScanService · 鸿蒙相机取景辅助、系统 CameraPicker 兜底与零权限相册选图（PhotoViewPicker）。
 *
 * 合规与隐私设计：
 * 1. 相册选图使用 `@kit.MediaLibraryKit` 的 `photoAccessHelper.PhotoViewPicker`，无需申请存储/相册读取权限；
 * 2. 私密模式拍照与选图均只在应用沙箱私有临时路径处理（绝不落入系统公共相册），
 *    读取编码转交 Rust 加密落盘后立即物理删除临时明文文件；
 * 3. 相机权限受限或模拟器无硬件摄像头时，自动回退 `@kit.CameraKit` `cameraPicker.pick`。
 */

import { camera, cameraPicker } from '@kit.CameraKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { abilityAccessCtrl, type Permissions } from '@kit.AbilityKit';
import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService } from './CoreBridgeService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotCamera';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface CapturedPhotoPayload {
  fileName: string;
  base64Data: string;
  mimeType: string;
  sandboxUri: string;
}

class CameraScanServiceImpl {
  async ensureCameraPermission(context: common.UIAbilityContext): Promise<boolean> {
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      const permissions: Array<Permissions> = ['ohos.permission.CAMERA'];
      const result = await atManager.requestPermissionsFromUser(context, permissions);
      return result.authResults.length > 0 && result.authResults[0] === 0;
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'request camera permission failed: %{public}s', `${err}`);
      return false;
    }
  }

  encodeJpegBytes(bytes: Uint8Array, isPrivate: boolean): CapturedPhotoPayload {
    const stamp = Date.now();
    const fileName = isPrivate ? `private_photo_${stamp}.jpg` : `photo_${stamp}.jpg`;
    const base64 = new util.Base64Helper().encodeToStringSync(bytes);
    const payload: CapturedPhotoPayload = {
      fileName,
      base64Data: `data:image/jpeg;base64,${base64}`,
      mimeType: 'image/jpeg',
      sandboxUri: '',
    };
    return payload;
  }

  /**
   * 相机界面左下角「插入本地图片」：使用系统零权限 PhotoViewPicker 选图，
   * 流式读取后立即清理，私密模式下绝不写回公共相册。
   */
  async pickLocalPhoto(
    _context: common.UIAbilityContext,
    isPrivate: boolean,
  ): Promise<CapturedPhotoPayload | null> {
    const picker = new photoAccessHelper.PhotoViewPicker();
    const options = new photoAccessHelper.PhotoSelectOptions();
    options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    options.maxSelectNumber = 1;

    const result = await picker.select(options);
    if (!result || !result.photoUris || result.photoUris.length === 0) {
      return null;
    }
    const srcUri = result.photoUris[0];
    const lower = srcUri.toLowerCase();
    const mimeType = lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg';
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const stamp = Date.now();
    const fileName = isPrivate ? `private_gallery_${stamp}.${ext}` : `gallery_${stamp}.${ext}`;

    const srcFile = fs.openSync(srcUri, fs.OpenMode.READ_ONLY);
    try {
      const stat = fs.statSync(srcFile.fd);
      if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
        throw new Error('图片大小超出限制（上限 20 MB）');
      }
      const buffer = new ArrayBuffer(stat.size);
      fs.readSync(srcFile.fd, buffer);
      const bytes = new Uint8Array(buffer);
      const base64 = new util.Base64Helper().encodeToStringSync(bytes);
      const payload: CapturedPhotoPayload = {
        fileName,
        base64Data: `data:${mimeType};base64,${base64}`,
        mimeType,
        sandboxUri: '',
      };
      return payload;
    } finally {
      try {
        fs.closeSync(srcFile.fd);
      } catch {
        // ignore close error
      }
    }
  }

  /**
   * 系统 CameraPicker 拍照（免权限兜底方案）。
   */
  async capturePhoto(
    context: common.UIAbilityContext,
    isPrivate: boolean,
  ): Promise<CapturedPhotoPayload | null> {
    const tmpDir = `${coreBridgeService.getCacheDir()}/capture_tmp`;
    if (!fs.accessSync(tmpDir)) {
      fs.mkdirSync(tmpDir, true);
    }
    const stamp = Date.now();
    const fileName = isPrivate ? `private_photo_${stamp}.jpg` : `photo_${stamp}.jpg`;
    const sandboxPath = `${tmpDir}/${fileName}`;
    const saveUri = fileUri.getUriFromPath(sandboxPath);

    const pickerProfile: cameraPicker.PickerProfile = {
      cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK,
      saveUri,
    };

    try {
      const result = await cameraPicker.pick(
        context,
        [cameraPicker.PickerMediaType.PHOTO],
        pickerProfile,
      );
      if (result.resultCode !== 0 || !result.resultUri) {
        return null;
      }
      const bytes = this.readFileBytes(sandboxPath);
      const base64 = new util.Base64Helper().encodeToStringSync(bytes);
      return {
        fileName,
        base64Data: `data:image/jpeg;base64,${base64}`,
        mimeType: 'image/jpeg',
        sandboxUri: isPrivate ? '' : result.resultUri,
      };
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'cameraPicker failed: %{public}s', `${err}`);
      throw new Error(`拍照失败：${err}`);
    } finally {
      this.safeUnlink(sandboxPath);
    }
  }

  readScannedDocument(sandboxPath: string, isPrivate: boolean): CapturedPhotoPayload {
    try {
      const bytes = this.readFileBytes(sandboxPath);
      const base64 = new util.Base64Helper().encodeToStringSync(bytes);
      const stamp = Date.now();
      return {
        fileName: isPrivate ? `private_scan_${stamp}.jpg` : `scan_${stamp}.jpg`,
        base64Data: `data:image/jpeg;base64,${base64}`,
        mimeType: 'image/jpeg',
        sandboxUri: '',
      };
    } finally {
      this.safeUnlink(sandboxPath);
    }
  }

  private readFileBytes(path: string): Uint8Array {
    const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
    try {
      const stat = fs.statSync(path);
      const buffer = new ArrayBuffer(stat.size);
      fs.readSync(file.fd, buffer);
      return new Uint8Array(buffer);
    } finally {
      fs.closeSync(file);
    }
  }

  private safeUnlink(path: string): void {
    try {
      if (fs.accessSync(path)) {
        fs.unlinkSync(path);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

export const cameraScanService = new CameraScanServiceImpl();
