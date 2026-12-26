/**
 * CameraScanService · 鸿蒙免权限拍照（CameraPicker）与文档扫描（DocumentScanner）。
 *
 * 合规与隐私设计：
 * 1. 常规拍照使用 `@kit.CameraKit` 的 `cameraPicker.pick`，无需申请 `ohos.permission.CAMERA`；
 * 2. 私密模式拍照显式将 `saveUri` 指向应用沙箱私有临时路径（绝不落入系统公共相册），
 *    读取加密后立即物理删除临时明文文件；
 * 3. 文档/发票/白板扫描通过 `@kit.VisionKit` 的 `DocumentScanner` 自动切边矫正后入库。
 */

import { camera, cameraPicker } from '@kit.CameraKit';
import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService } from './CoreBridgeService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotCamera';

export interface CapturedPhotoPayload {
  fileName: string;
  base64Data: string;
  mimeType: string;
  sandboxUri: string;
}

class CameraScanServiceImpl {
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
      // 私密或普通临时明文在转交 Rust 落盘后一律立即清除，避免残留缓存目录。
      this.safeUnlink(sandboxPath);
    }
  }

  /**
   * 文档扫描入口：在宿主 UI 页拉起 `@kit.VisionKit` DocumentScanner 后回传沙箱文件路径，
   * 此处负责读取并清理临时明文（私密模式下同样禁止落盘系统相册）。
   */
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
