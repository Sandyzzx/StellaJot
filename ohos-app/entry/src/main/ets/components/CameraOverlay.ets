/**
 * CameraOverlay · 鸿蒙原生全屏相机取景器（内嵌「本地图片」相册入口）。
 *
 * 交互规范（遵循 stellajot-mobile-ux）：
 * - 点击便签/笔记相机按钮直接进入本取景界面，无需多余中间菜单；
 * - 左下角提供零权限「本地图片」入口（PhotoViewPicker），拍照与选本地图同屏完成；
 * - 中间快门按钮在实时预览就绪时直接静默抓取 JPEG（不写入系统相册），无硬件预览时回退系统 CameraPicker；
 * - 右下角提供前后镜头切换（或系统相机兜底）。
 */

import { camera } from '@kit.CameraKit';
import { image } from '@kit.ImageKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import type common from '@ohos.app.ability.common';
import { cameraScanService, type CapturedPhotoPayload } from '../services/CameraScanService';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotCameraOverlay';

@Component
export struct CameraOverlay {
  @Prop isPrivate: boolean = false;
  onResult: (payload: CapturedPhotoPayload | null) => void = () => {};

  @State private liveReady: boolean = false;
  @State private busy: boolean = false;
  @State private useFront: boolean = false;
  @State private statusTip: string = '正在开启相机…';

  private xController: XComponentController = new XComponentController();
  private surfaceId: string = '';
  private cameraInput: camera.CameraInput | null = null;
  private previewOutput: camera.PreviewOutput | null = null;
  private photoOutput: camera.PhotoOutput | null = null;
  private photoSession: camera.PhotoSession | null = null;
  private captureResolver: ((payload: CapturedPhotoPayload | null) => void) | null = null;

  aboutToDisappear(): void {
    void this.releaseCamera();
  }

  private async releaseCamera(): Promise<void> {
    this.liveReady = false;
    try {
      if (this.photoSession) {
        await this.photoSession.stop();
        await this.photoSession.release();
        this.photoSession = null;
      }
    } catch {
      this.photoSession = null;
    }
    try {
      if (this.cameraInput) {
        await this.cameraInput.close();
        this.cameraInput = null;
      }
    } catch {
      this.cameraInput = null;
    }
    try {
      if (this.previewOutput) {
        await this.previewOutput.release();
        this.previewOutput = null;
      }
    } catch {
      this.previewOutput = null;
    }
    try {
      if (this.photoOutput) {
        await this.photoOutput.release();
        this.photoOutput = null;
      }
    } catch {
      this.photoOutput = null;
    }
  }

  private async startLivePreview(): Promise<void> {
    await this.releaseCamera();
    if (!this.surfaceId) {
      return;
    }
    const ctx = getContext(this) as common.UIAbilityContext;
    const granted = await cameraScanService.ensureCameraPermission(ctx);
    if (!granted) {
      this.statusTip = '未授予相机权限，可点快门调用系统相机或点左下角选本地图片';
      return;
    }
    try {
      const manager = camera.getCameraManager(ctx);
      const cameras = manager.getSupportedCameras();
      if (!cameras || cameras.length === 0) {
        this.statusTip = '未检测到可用摄像头，可点左下角插入本地图片';
        return;
      }
      const targetPos = this.useFront
        ? camera.CameraPosition.CAMERA_POSITION_FRONT
        : camera.CameraPosition.CAMERA_POSITION_BACK;
      const device = cameras.find((c) => c.cameraPosition === targetPos) ?? cameras[0];
      const capability = manager.getSupportedOutputCapability(device, camera.SceneMode.NORMAL_PHOTO);
      if (!capability || capability.previewProfiles.length === 0 || capability.photoProfiles.length === 0) {
        this.statusTip = '当前设备预览受限，可点快门调用系统相机或点左下角选本地图片';
        return;
      }

      const previewProfile = capability.previewProfiles[0];
      const photoProfile = capability.photoProfiles[capability.photoProfiles.length - 1];

      const input = manager.createCameraInput(device);
      await input.open();
      this.cameraInput = input;

      const preview = manager.createPreviewOutput(previewProfile, this.surfaceId);
      this.previewOutput = preview;

      const photo = manager.createPhotoOutput(photoProfile);
      photo.on('photoAvailable', (err, photoObj: camera.Photo) => {
        const resolver = this.captureResolver;
        this.captureResolver = null;
        if (err || !photoObj) {
          hilog.error(LOG_DOMAIN, LOG_TAG, 'photoAvailable error: %{public}s', `${err}`);
          if (resolver) {
            resolver(null);
          }
          return;
        }
        const mainImage = photoObj.main;
        mainImage.getComponent(image.ComponentType.JPEG, (compErr, component: image.Component) => {
          try {
            if (compErr || !component || !component.byteBuffer) {
              if (resolver) {
                resolver(null);
              }
              return;
            }
            const bytes = new Uint8Array(component.byteBuffer.slice(0));
            const payload = cameraScanService.encodeJpegBytes(bytes, this.isPrivate);
            if (resolver) {
              resolver(payload);
            }
          } finally {
            photoObj.release();
          }
        });
      });
      this.photoOutput = photo;

      const session = manager.createSession(camera.SceneMode.NORMAL_PHOTO) as camera.PhotoSession;
      session.beginConfig();
      session.addInput(input);
      session.addOutput(preview);
      session.addOutput(photo);
      await session.commitConfig();
      await session.start();
      this.photoSession = session;
      this.liveReady = true;
      this.statusTip = '';
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'live preview init fallback: %{public}s', `${err}`);
      await this.releaseCamera();
      this.statusTip = '点击中间快门启动系统相机，或点左下角插入本地图片';
    }
  }

  private async handleShutter(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    const ctx = getContext(this) as common.UIAbilityContext;
    try {
      if (this.liveReady && this.photoOutput) {
        const payload = await new Promise<CapturedPhotoPayload | null>((resolve) => {
          this.captureResolver = resolve;
          const setting: camera.PhotoCaptureSetting = {
            quality: camera.QualityLevel.QUALITY_LEVEL_HIGH,
            rotation: camera.ImageRotation.ROTATION_0,
            mirror: this.useFront,
          };
          this.photoOutput?.capture(setting).catch((err: Object) => {
            hilog.error(LOG_DOMAIN, LOG_TAG, 'photoOutput capture failed: %{public}s', `${err}`);
            this.captureResolver = null;
            resolve(null);
          });
        });
        if (payload) {
          await this.releaseCamera();
          this.onResult(payload);
          return;
        }
      }
      // 兜底：释放预览后调用系统 CameraPicker
      await this.releaseCamera();
      const picked = await cameraScanService.capturePhoto(ctx, this.isPrivate);
      if (picked) {
        this.onResult(picked);
      } else {
        await this.startLivePreview();
      }
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'shutter failed: %{public}s', `${err}`);
      this.statusTip = '拍照失败，请重试或选择本地图片';
    } finally {
      this.busy = false;
    }
  }

  private async handlePickLocalPhoto(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    const ctx = getContext(this) as common.UIAbilityContext;
    try {
      const picked = await cameraScanService.pickLocalPhoto(ctx, this.isPrivate);
      if (picked) {
        await this.releaseCamera();
        this.onResult(picked);
      }
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'pickLocalPhoto failed: %{public}s', `${err}`);
      this.statusTip = '读取本地图片失败，请重试';
    } finally {
      this.busy = false;
    }
  }

  private async handleFlipCamera(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.useFront = !this.useFront;
    await this.startLivePreview();
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      // 全屏相机取景画布
      XComponent({
        id: 'stellajot_camera_preview',
        type: XComponentType.SURFACE,
        controller: this.xController,
      })
        .onLoad(() => {
          this.surfaceId = this.xController.getXComponentSurfaceId();
          void this.startLivePreview();
        })
        .width('100%')
        .height('100%')

      if (!this.liveReady && this.statusTip) {
        Column({ space: 10 }) {
          Text(this.isPrivate ? '私密拍照 · 加密不入相册' : '星便签相机')
            .fontSize(18)
            .fontWeight(FontWeight.Bold)
            .fontColor('#FFFFFF')
          Text(this.statusTip)
            .fontSize(13)
            .fontColor('#D1D5DB')
            .textAlign(TextAlign.Center)
            .padding({ left: 28, right: 28 })
        }
      }

      // 顶栏（关闭 + 私密标识 + 翻转镜头）
      Row() {
        Button('✕')
          .width(44)
          .height(44)
          .borderRadius(22)
          .backgroundColor('#66000000')
          .fontColor('#FFFFFF')
          .fontSize(18)
          .onClick(() => {
            void this.releaseCamera();
            this.onResult(null);
          })

        Blank()

        if (this.isPrivate) {
          Text('私密模式 · 不入相册')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .padding({ left: 12, right: 12, top: 6, bottom: 6 })
            .borderRadius(999)
            .backgroundColor('#884F46E5')
        }

        Blank()

        Button('切镜')
          .height(40)
          .padding({ left: 12, right: 12 })
          .borderRadius(20)
          .backgroundColor('#66000000')
          .fontColor('#FFFFFF')
          .fontSize(13)
          .onClick(() => {
            void this.handleFlipCamera();
          })
      }
      .width('100%')
      .padding({ left: 18, right: 18, top: 48, bottom: 12 })
      .position({ x: 0, y: 0 })

      // 底栏（左下角本地图片 + 中间大快门 + 右下角系统相机）
      Row() {
        // 左下角：插入本地图片（零权限 PhotoViewPicker）
        Button('本地图片')
          .height(44)
          .padding({ left: 14, right: 14 })
          .borderRadius(22)
          .backgroundColor('#88111827')
          .fontColor('#FFFFFF')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .enabled(!this.busy)
          .onClick(() => {
            void this.handlePickLocalPhoto();
          })

        Blank()

        // 中间快门按钮
        Stack({ alignContent: Alignment.Center }) {
          Circle()
            .width(74)
            .height(74)
            .fill(Color.Transparent)
            .stroke('#FFFFFF')
            .strokeWidth(4)
          Circle()
            .width(58)
            .height(58)
            .fill(this.busy ? '#9CA3AF' : '#FFFFFF')
        }
        .width(78)
        .height(78)
        .onClick(() => {
          void this.handleShutter();
        })

        Blank()

        // 右下角：系统相机（HDR/变焦兜底）
        Button('系统相机')
          .height(44)
          .padding({ left: 14, right: 14 })
          .borderRadius(22)
          .backgroundColor('#88111827')
          .fontColor('#FFFFFF')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .enabled(!this.busy)
          .onClick(async () => {
            if (this.busy) {
              return;
            }
            this.busy = true;
            try {
              await this.releaseCamera();
              const ctx = getContext(this) as common.UIAbilityContext;
              const picked = await cameraScanService.capturePhoto(ctx, this.isPrivate);
              if (picked) {
                this.onResult(picked);
              } else {
                await this.startLivePreview();
              }
            } catch {
              this.statusTip = '系统相机未返回照片，请重试';
            } finally {
              this.busy = false;
            }
          })
      }
      .width('100%')
      .padding({ left: 20, right: 20, top: 18, bottom: 38 })
      .backgroundColor('#66000000')
      .position({ x: 0, y: '100%' })
      .translate({ y: -134 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#000000')
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
