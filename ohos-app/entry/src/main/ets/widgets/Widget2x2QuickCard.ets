/**
 * Widget2x2QuickCard · 2×2 极速记录卡（今日进度 + 写一句/语音/拍照/私密盲写四合一）。
 * 零私密内容泄露；使用 @LocalStorageProp 局部刷新避免闪烁。
 */

const storage2x2 = new LocalStorage();

@Entry(storage2x2)
@Component
struct Widget2x2QuickCard {
  @LocalStorageProp('doneCount') doneCount: number = 0;
  @LocalStorageProp('totalCount') totalCount: number = 0;

  private openAction(launchAction: string): void {
    postCardAction(this, {
      action: 'router',
      abilityName: 'EntryAbility',
      params: { launchAction },
    });
  }

  build() {
    Column({ space: 8 }) {
      Row() {
        Text('星便签')
          .fontSize(13)
          .fontWeight(FontWeight.Bold)
          .fontColor('#1E2235')
        Blank()
        Text(`${this.doneCount}/${this.totalCount}`)
          .fontSize(11)
          .fontWeight(FontWeight.Medium)
          .fontColor('#059669')
          .backgroundColor('#ECFDF5')
          .padding({ left: 6, right: 6, top: 2, bottom: 2 })
          .borderRadius(999)
      }
      .width('100%')

      Grid() {
        GridItem() {
          this.quickCell('✎', '写一句', '#EEF0FF', '#4F46E5', () => this.openAction('quick_note'))
        }
        GridItem() {
          this.quickCell('🎙', '语音', '#ECFDF5', '#059669', () => this.openAction('voice_note'))
        }
        GridItem() {
          this.quickCell('📷', '拍照', '#EFF6FF', '#2563EB', () => this.openAction('camera_note'))
        }
        GridItem() {
          this.quickCell('🔒', '私密', '#F5F3FF', '#6D28D9', () => this.openAction('private_blind_write'))
        }
      }
      .columnsTemplate('1fr 1fr')
      .rowsTemplate('1fr 1fr')
      .columnsGap(6)
      .rowsGap(6)
      .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
    .padding(12)
    .backgroundColor('#FFFFFF')
    .borderRadius(18)
  }

  @Builder
  quickCell(icon: string, label: string, bg: string, fg: string, onTap: () => void) {
    Column({ space: 2 }) {
      Text(icon).fontSize(15)
      Text(label)
        .fontSize(11)
        .fontWeight(FontWeight.Medium)
        .fontColor(fg)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor(bg)
    .borderRadius(12)
    .onClick(onTap)
  }
}
