/**
 * EntryBackupAbility · 鸿蒙系统换机克隆与云空间整机备份扩展。
 * 配合 `backup_config.json`，仅备份 `stellajot.db`、普通附件与加密私密密文，自动排除临时明文目录。
 */

import { BackupExtensionAbility, BundleVersion } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN = 0x534A;
const LOG_TAG = 'StellaJotBackup';

export default class EntryBackupAbility extends BackupExtensionAbility {
  async onBackup(): Promise<void> {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'System backup started for StellaJot sandbox');
  }

  async onRestore(bundleVersion: BundleVersion): Promise<void> {
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      'System restore finished from version %{public}s',
      bundleVersion.name,
    );
  }
}
