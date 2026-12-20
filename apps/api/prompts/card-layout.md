整張卡是 400×400 像素，顯示時會等比例縮小。picture 放在 figure 和 point 中間，可用的範圍寬 352、高約 180 像素（point 或 detail 超過一行時約 130），會自動置中。picture 是一個節點，寫成 JSON 字串。

- 節點有四種：
  - `{"type":"box","class":"…","children":[…]}`：容器。
  - `{"type":"text","class":"…","text":"…"}`：短標籤。
  - `{"type":"icon","name":"hand-coins","weight":"fill","class":"size-16 text-[{{accent}}]"}`：Phosphor icon。name 是 kebab-case 的英文名稱，例如 person、user、coins、piggy-bank、hand-coins、calendar-check、calendar-blank、first-aid-kit、house-line、plant、tooth、phone-call、identification-card、bank、arrow-right；weight 可以是 regular、bold、fill、duotone、light、thin。
  - `{"type":"chart","width":320,"height":150,"option":{…}}`：Apache ECharts 圖表，width、height 是像素，option 是 ECharts 的 option。series.type 只能用 bar、line、pie、gauge、funnel、scatter、radar；option 只能用 series、xAxis、yAxis、grid、legend、title、color、textStyle、radar、polar、angleAxis、radiusAxis、dataset。圖表文字的 fontSize 至少 20。
- class 只能寫 Tailwind CSS v4 的 class，可以用任意值。不要用圖片、網址或背景圖。

## 選哪一種圖

由上往下選第一個符合的：

1. 幾分之幾、幾成、每幾人有幾人：5 個相同的 icon 排一排，或 10 個排成兩排、每排 5 個，每個至少 size-14，符合的用 {{accent}}，其他用 {{muted}}。畫出來的數量要和數字一致，例如 2 成是 10 個裡面 2 個。
2. 兩三個金額可以比較（原本和加上後、自付和補助、不同身分）：橫的長條，長度照實際比例，主角用 {{accent}}，其他用 {{muted}}，旁邊標名稱和數字。
3. 占整體的一部分：圓餅圖或環狀圖，主角用 {{accent}}，其他用 {{muted}}。
4. 期限或期間，數量在 15 以內：一格一格的方塊或 calendar-blank，數量等於天數或月數。
5. 先做什麼再做什麼：2 到 3 個 icon，中間用 arrow-right 連起來。
6. 其他：一個大 icon（size-32 左右），選和這張卡的事情直接相關的。不要每張都用 calendar-check 或 hand-coins。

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
