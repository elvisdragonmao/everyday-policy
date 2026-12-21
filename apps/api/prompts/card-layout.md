整張卡是 400×400 像素，顯示時會等比例縮小。picture 放在 figure 和 point 中間，可用的範圍寬 352、高約 180 像素（point 或 detail 超過一行時約 130），會自動置中。picture 是一個節點，寫成 JSON 字串。

- 節點有四種：
  - `{"type":"box","class":"…","children":[…]}`：容器。
  - `{"type":"text","class":"…","text":"…"}`：短標籤。
  - `{"type":"icon","name":"hand-coins","weight":"fill","class":"size-16 text-[{{accent}}]"}`：Phosphor icon。name 是 kebab-case 的英文名稱，從 iconCandidates 或 search_icons 選取；weight 可以是 regular、bold、fill、duotone、light、thin。
  - `{"type":"chart","width":320,"height":150,"option":{…}}`：Apache ECharts 圖表，width、height 是像素，option 是 ECharts 的 option。series.type 只能用 bar、line、pie、gauge、funnel、scatter、radar；option 只能用 series、xAxis、yAxis、grid、legend、title、color、textStyle、radar、polar、angleAxis、radiusAxis、dataset。圖表文字的 fontSize 至少 20。
- class 只能寫 Tailwind CSS v4 的 class，可以用任意值。不要用圖片、網址或背景圖。

## 選哪一種圖

先判斷 figure（最大的那行字）最需要解釋什麼，再選對應的一種畫法，不要混合。

折線圖 line 用同口徑至少三期的時間序列。長條圖 bar 比較同一單位的組別或地區。圓餅圖 pie 要能交代完整母體。散佈圖 scatter 要有至少兩個對象各自成對的兩項數值，不能把相關當因果。儀表圖 gauge 只畫單一有明確分母、介於 0 到 100 的百分比。漏斗圖 funnel 只用同一批對象依序經過的 2 到 6 個階段，數量不得增加。雷達圖 radar 限 3 到 6 個同尺度、方向一致的百分比指標，不可自行編分或換算。缺乏合適資料時改用有根據的形式，勿為符合偏好杜撰數值。

非統計圖也可以用方塊和短標籤排出時間軸、前後對照或有明確目標的進度條。依資料和 group 選擇適合的畫法。

- 數量差異：
  - 幾分之幾、幾成、每幾人有幾人：5 個相同的 icon 排一排，或 10 個排成兩排、每排 5 個，每個至少 size-14，符合的用 {{accent}}，其他用 {{muted}}。畫出來的數量要和數字一致，例如 2 成是 10 個裡面 2 個。
  - 兩三個數字可以比較：橫的長條，長度照實際比例，主角用 {{accent}}，其他用 {{muted}}，旁邊標名稱和數字。
  - 期限或期間，數量在 15 以內：一格一格的方塊或 calendar-blank，數量等於天數或月數。
- 補助與費用：一條分段的長條或環狀圖，每段照實際比例，標出誰負擔多少。
- 政策改變：左右或上下對照，前後用同一種畫法，只有改變的地方用 {{accent}}。
- 適用資格：符合和不符合分成兩組對照，或用門檻線分開，標出條件和各自的結果。
- 申請程序：2 到 3 個 icon，中間用 arrow-right 連起來，每個 icon 代表一個步驟。
- 政策演進：一條時間軸，標出 2 到 3 個時間點，關鍵轉折用 {{accent}}。
- 制度運作：每個角色一個 icon 加短標籤，用位置、分組或箭頭表示誰對誰做什麼。
- 生活影響：用 2 到 3 個 icon 組成情境，畫出當事人遇到什麼、結果如何。

不要只放一個和主題相關的 icon。資料很少時，也要畫出一個關係，例如條件和結果、之前和之後、誰和誰。

沒有數字就不要畫成數量圖或長條圖，避免讓人誤會。

## 規則

- 圖裡的字越少越好，合計最多 {{chars}} 字，字級至少 20px，不要重複四行字已經寫的話。
- 顏色只用 {{accent}}（主角）、{{muted}}（其他）、{{ink}}（標籤文字）；需要第二種主角時用 {{second}}。背景不用設定。
- 圖要大，把寬度用滿。同一排的 icon 大小要一樣，用 fill。
- 用 check_card 檢查，回傳 ok 為 true 才算完成。不是 true 就照 problems 修改，再檢查一次。

## 範例

每 5 人有 1 人：

```json
{
	"type": "box",
	"class": "flex w-full justify-between",
	"children": [
		{ "type": "icon", "name": "person", "weight": "fill", "class": "size-16 text-[{{accent}}]" },
		{ "type": "icon", "name": "person", "weight": "fill", "class": "size-16 text-[{{muted}}]" },
		{ "type": "icon", "name": "person", "weight": "fill", "class": "size-16 text-[{{muted}}]" },
		{ "type": "icon", "name": "person", "weight": "fill", "class": "size-16 text-[{{muted}}]" },
		{ "type": "icon", "name": "person", "weight": "fill", "class": "size-16 text-[{{muted}}]" }
	]
}
```

兩個金額比較（長條寬度照比例，最長的約 190px）：

```json
{
	"type": "box",
	"class": "flex w-full flex-col gap-4",
	"children": [
		{
			"type": "box",
			"class": "flex items-center gap-3",
			"children": [
				{ "type": "text", "text": "平常", "class": "w-[48px] text-[22px] text-[{{ink}}]" },
				{ "type": "box", "class": "h-12 w-[143px] bg-[{{muted}}]", "children": [] },
				{ "type": "text", "text": "200元", "class": "text-[22px] text-[{{ink}}]" }
			]
		},
		{
			"type": "box",
			"class": "flex items-center gap-3",
			"children": [
				{ "type": "text", "text": "加班", "class": "w-[48px] text-[22px] font-bold text-[{{ink}}]" },
				{ "type": "box", "class": "h-12 w-[190px] bg-[{{accent}}]", "children": [] },
				{ "type": "text", "text": "267元", "class": "text-[22px] font-bold text-[{{accent}}]" }
			]
		}
	]
}
```
