/**
 * BackupService · 基于 DocumentViewPicker 的 Windows ↔ 鸿蒙单文件 ZIP 备份互通。
 */

import { picker, fileIo as fs } from '@kit.CoreFileKit';
import type common from '@ohos.app.ability.common';
import { coreBridgeService } from './CoreBridgeService';

class BackupServiceImpl {
  async pickZipForImport(context: common.UIAbilityContext): Promise<string | null> {
    const docPicker = new picker.DocumentViewPicker(context);
    const options = new picker.DocumentSelectOptions();
    options.maxSelectNumber = 1;
    options.fileSuffixFilters = ['.zip'];
    const uris = await docPicker.select(options);
    if (!uris || uris.length === 0) {
      return null;
    }
    // 拷贝到沙箱临时区供 Rust `inspect_backup` / `stage_in_place_restore` 校验解压。
    const stagingPath = `${coreBridgeService.getCacheDir()}/import_${Date.now()}.zip`;
    const src = fs.openSync(uris[0], fs.OpenMode.READ_ONLY);
    const dst = fs.openSync(stagingPath, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try {
      const buf = new ArrayBuffer(64 * 1024);
      let readLen = fs.readSync(src.fd, buf);
      while (readLen > 0) {
        fs.writeSync(dst.fd, buf, { length: readLen });
        readLen = fs.readSync(src.fd, buf);
      }
    } finally {
      fs.closeSync(src);
      fs.closeSync(dst);
    }
    return stagingPath;
  }

  async exportZipToPicker(context: common.UIAbilityContext, localZipPath: string): Promise<string | null> {
    const docPicker = new picker.DocumentViewPicker(context);
    const saveOptions = new picker.DocumentSaveOptions();
    const baseName = localZipPath.split('/').pop() ?? `星便签备份-${Date.now()}.zip`;
    saveOptions.newFileNames = [baseName];
    const uris = await docPicker.save(saveOptions);
    if (!uris || uris.length === 0) {
      return null;
    }
    const src = fs.openSync(localZipPath, fs.OpenMode.READ_ONLY);
    const dst = fs.openSync(uris[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
    try {
      const buf = new ArrayBuffer(64 * 1024);
      let readLen = fs.readSync(src.fd, buf);
      while (readLen > 0) {
        fs.writeSync(dst.fd, buf, { length: readLen });
        readLen = fs.readSync(src.fd, buf);
      }
    } finally {
      fs.closeSync(src);
      fs.closeSync(dst);
    }
    return uris[0];
  }
}

export const backupService = new BackupServiceImpl();
