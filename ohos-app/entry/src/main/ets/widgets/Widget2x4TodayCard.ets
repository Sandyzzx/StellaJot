/**
 * Widget2x4TodayCard · 2×4 今日待办直接勾选交互卡。
 *
 * 借鉴《便单》卡片性能实践：
 * - 扁平布局 + @LocalStorageProp 局部更新，杜绝整卡重绘闪烁；
 * - 点击圆圈通过 postCardAction('message') 携带唯一 operationId 直接勾选完成，无需打开 App；
 * - 零私密内容泄露。
 */

interface TodoItemRow {
  id: string;
  title: string;
  timeLabel: string;
  overdue: boolean;
  version: number;
}

const storage2x4 = new LocalStorage();

@Entry(storage2x4)
@Component
struct Widget2x4TodayCard {
  @LocalStorageProp('dayLabel') dayLabel: string = '今天';
  @LocalStorageProp('doneCount') doneCount: number = 0;
  @LocalStorageProp('totalCount') totalCount: number = 0;
  @LocalStorageProp('todos') todos: TodoItemRow[] = [];

  build() {
    Column({ space: 6 }) {
      Row() {
        Text(`星便签 · ${this.dayLabel}`)
          .fontSize(13)
          .fontWeight(FontWeight.Bold)
          .fontColor('#1E2235')
        Blank()
        Text(`已完成 ${this.doneCount}/${this.totalCount}`)
          .fontSize(11)
          .fontColor('#059669')
        Button('+')
          .type(ButtonType.Circle)
          .width(24)
          .height(24)
          .margin({ left: 8 })
          .fontSize(14)
          .backgroundColor('#5B62F6')
          .fontColor('#FFFFFF')
          .onClick(() => {
            postCardAction(this, {
              action: 'router',
              abilityName: 'EntryAbility',
              params: { launchAction: 'quick_note' },
            });
          })
      }
      .width('100%')

      if (this.todos.length === 0) {
        Column() {
          Text('今日待办已清空，享受轻盈的一天 ✦')
            .fontSize(12)
            .fontColor('#6B7280')
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else {
        Column({ space: 4 }) {
          ForEach(this.todos.slice(0, 3), (item: TodoItemRow) => {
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
                      operationId: `w2x4_${item.id}_${item.version}`,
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
            .height(26)
          }, (item: TodoItemRow) => `${item.id}_${item.version}`)
        }
        .width('100%')
        .layoutWeight(1)
      }
    }
    .width('100%')
    .height('100%')
    .padding(12)
    .backgroundColor('#FFFFFF')
    .borderRadius(18)
  }
}
