/**
 * Widget4x4AgendaCard · 4×4 日程与速记综合卡（大屏手机 / 折叠屏 / 平板）。
 * 上半区直接勾选今日待办，中区展示最近 1 条普通便签预览，底栏提供 4 键极速记录。
 */

interface AgendaTodoRow {
  id: string;
  title: string;
  timeLabel: string;
  overdue: boolean;
  version: number;
}

const storage4x4 = new LocalStorage();

@Entry(storage4x4)
@Component
struct Widget4x4AgendaCard {
  @LocalStorageProp('dayLabel') dayLabel: string = '今天';
  @LocalStorageProp('doneCount') doneCount: number = 0;
  @LocalStorageProp('totalCount') totalCount: number = 0;
  @LocalStorageProp('todos') todos: AgendaTodoRow[] = [];
  @LocalStorageProp('latestNotePreview') latestNotePreview: string = '轻点底部按钮随手记一条…';

  private launch(action: string): void {
    postCardAction(this, {
      action: 'router',
      abilityName: 'EntryAbility',
      params: { launchAction: action },
    });
  }

  build() {
    Column({ space: 10 }) {
      Row() {
        Text(`星便签 · ${this.dayLabel}`)
          .fontSize(14)
          .fontWeight(FontWeight.Bold)
          .fontColor('#1E2235')
        Blank()
        Text(`${this.doneCount}/${this.totalCount}`)
          .fontSize(11)
          .fontWeight(FontWeight.Medium)
          .fontColor('#059669')
          .backgroundColor('#ECFDF5')
          .padding({ left: 8, right: 8, top: 2, bottom: 2 })
          .borderRadius(999)
      }
      .width('100%')

      Column({ space: 6 }) {
        if (this.todos.length === 0) {
          Text('今天没有未完成待办')
            .fontSize(12)
            .fontColor('#6B7280')
            .padding({ top: 12, bottom: 12 })
        } else {
          ForEach(this.todos.slice(0, 4), (item: AgendaTodoRow) => {
            Row({ space: 8 }) {
              Button('')
                .type(ButtonType.Circle)
                .width(18)
                .height(18)
                .backgroundColor('#FFFFFF')
                .border({ width: 1.5, color: item.overdue ? '#DC2626' : '#5B62F6' })
                .onClick(() => {
                  postCardAction(this, {
                    action: 'message',
                    params: {
                      action: 'complete_todo',
                      itemId: item.id,
                      baseVersion: item.version,
                      operationId: `w4x4_${item.id}_${item.version}`,
                    },
                  });
                })
              Text(item.title)
                .fontSize(12)
                .fontColor('#1E2235')
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)
              if (item.timeLabel.length > 0) {
                Text(item.timeLabel)
                  .fontSize(10)
                  .fontColor(item.overdue ? '#DC2626' : '#059669')
              }
            }
            .width('100%')
          }, (item: AgendaTodoRow) => `${item.id}_${item.version}`)
        }
      }
      .width('100%')
      .layoutWeight(1)

      Column({ space: 4 }) {
        Text('最近便签')
          .fontSize(10)
          .fontColor('#6B7280')
        Text(this.latestNotePreview)
          .fontSize(12)
          .fontColor('#374151')
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding(8)
      .backgroundColor('#F6F7FB')
      .borderRadius(10)
      .onClick(() => this.launch('open_home'))

      Row({ space: 6 }) {
        this.dockBtn('写一句', '#EEF0FF', '#4F46E5', () => this.launch('quick_note'))
        this.dockBtn('语音', '#ECFDF5', '#059669', () => this.launch('voice_note'))
        this.dockBtn('拍照', '#EFF6FF', '#2563EB', () => this.launch('camera_note'))
        this.dockBtn('🔒 私密', '#F5F3FF', '#6D28D9', () => this.launch('private_blind_write'))
      }
      .width('100%')
    }
    .width('100%')
    .height('100%')
    .padding(14)
    .backgroundColor('#FFFFFF')
    .borderRadius(20)
  }

  @Builder
  dockBtn(label: string, bg: string, fg: string, onTap: () => void) {
    Text(label)
      .fontSize(11)
      .fontWeight(FontWeight.Medium)
      .fontColor(fg)
      .textAlign(TextAlign.Center)
      .layoutWeight(1)
      .height(30)
      .backgroundColor(bg)
      .borderRadius(10)
      .onClick(onTap)
  }
}
