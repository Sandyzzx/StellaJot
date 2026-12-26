/**
 * Widget1x1QuickCard · 1×1（1*2 极简胶囊）单点极速卡片。
 * 扁平布局，纯静态路由热区，零私密内容展示。
 */

const storage1x1 = new LocalStorage();

@Entry(storage1x1)
@Component
struct Widget1x1QuickCard {
  @LocalStorageProp('doneCount') doneCount: number = 0;
  @LocalStorageProp('totalCount') totalCount: number = 0;

  build() {
    Row({ space: 8 }) {
      Column({ space: 2 }) {
        Text('✦ 速记')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor('#1E2235')
        Text(this.totalCount > 0 ? `今日 ${this.doneCount}/${this.totalCount}` : '随手记一句')
          .fontSize(10)
          .fontColor('#6B7280')
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      .onClick(() => {
        postCardAction(this, {
          action: 'router',
          abilityName: 'EntryAbility',
          params: { launchAction: 'quick_note' },
        });
      })

      Button('🔒')
        .type(ButtonType.Circle)
        .width(34)
        .height(34)
        .fontSize(14)
        .backgroundColor('#EEF0FF')
        .fontColor('#5B62F6')
        .onClick(() => {
          postCardAction(this, {
            action: 'router',
            abilityName: 'EntryAbility',
            params: { launchAction: 'private_blind_write' },
          });
        })
    }
    .width('100%')
    .height('100%')
    .padding({ left: 12, right: 10, top: 8, bottom: 8 })
    .backgroundColor('#FFFFFF')
    .borderRadius(16)
  }
}
