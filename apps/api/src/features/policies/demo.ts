import type { ApiModels } from "../../validation.js";

type Card = ApiModels["PolicyCard"];
type Page = ApiModels["PolicyPage"];
const policy: Card = {
	id: "senior-health",
	title: "65 歲以上長者，健保費誰來付？",
	state: "中央補助修法 · 未公布",
	tags: ["醫療福利"]
};
const related: Card[] = [
	{ id: "taipei-premium", title: "臺北市老人健保費自付額補助", state: "實施中 · 地方政府", summary: "每月最高 826 元；資格須符合市府規定。", tags: ["地方補助"] },
	{ id: "low-income-premium", title: "中低收入戶健保費補助", state: "實施中 · 經濟資格補助", summary: "依年齡與經濟身分，適用部分或全額補助。", tags: ["經濟扶助"] },
	{ id: "premium-debt", title: "健保欠費分期與紓困基金貸款", state: "實施中 · 繳費協助", summary: "分期與貸款皆需還款，不等於免繳。", tags: ["經濟扶助"] }
];
const documents: Page["documents"] = [
	{ id: "progress", title: "修法官方進度", publisher: "立法院 · 10/27 咨請公布／查核 11/14", url: "https://lis.ly.gov.tw/lynewbill/", kind: "official" },
	{ id: "law", title: "目前有效的老人福利法", publisher: "全國法規資料庫 · 現行法", url: "https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=D0050037", kind: "official" },
	{
		id: "vote",
		title: "三讀條文與院會表決紀錄",
		publisher: "立法院公報 · 2026/10/16",
		referenceLabel: "立法院院會公報 · 原始表決紀錄",
		url: "https://lis.ly.gov.tw/lynewbill/upload/000009160/250000a/%E8%80%81%E4%BA%BA%E7%A6%8F%E5%88%A9%E6%B3%95%E4%BF%AE%E6%AD%A3%E7%AC%AC%E4%BA%8C%E5%8D%81%E4%BA%8C%E6%A2%9D%E6%A2%9D%E6%96%87.pdf",
		kind: "official"
	},
	{ id: "ey", title: "行政院對修法的三項疑慮", publisher: "政府說明 · 2026/11/05", referenceLabel: "查看政府估算與財源說明", url: "https://www.ey.gov.tw/36871/AnnoucePage2.aspx", kind: "official" },
	{ id: "news", title: "行政院宣布不予副署", publisher: "中央社報導 · 2026/11/06", url: "https://www.cna.com.tw/search/hysearchws.aspx?q=老人福利法", kind: "news" },
	{ id: "nhi", title: "健保署｜退休記得加健保", url: "https://cihtong.yunlin.gov.tw/News_Content.aspx?n=9906&s=549027", kind: "official", shownInDocuments: false },
	{ id: "population", title: "內政部戶政統計 · 2026/11/10", url: "https://www.ris.gov.tw/app/portal/346", kind: "official", shownInDocuments: false },
	{ id: "doctors", title: "醫師公會全聯會聲明", url: "https://www.tma.tw/", kind: "official", shownInDocuments: false }
];

const page: Page = {
	schemaVersion: 1,
	policy,
	asOf: "2026-11-14",
	followerCount: 1284,
	summary: [
		{ text: "滿 65 歲，目前不一定免繳健保費。", sourceIds: ["law"] },
		{ text: "中央擴大補助修法已三讀，不副署、未公布。", sourceIds: ["vote", "news"] },
		{ text: "補助依投保身分、經濟條件與戶籍地辦理。", sourceIds: ["nhi", "law"] }
	],
	cover: {
		src: "/figma/nhi.webp",
		alt: "健保署臺北業務組",
		credit: "封面：Solomon203 · CC BY-SA 4.0（裁切）",
		creditUrl: "https://commons.wikimedia.org/wiki/File:NHI_Building%2C_NHIA_Taipei_Division_20230708.jpg"
	},
	background: [
		{ text: "退休不等於退出健保。符合眷屬資格者，通常依附配偶或子女投保；沒有可依附對象等法定情形，才以地區人口身分投保。誰繳、繳多少，會因投保身分而不同。", sourceIds: ["nhi"] },
		{ text: "健保費：為維持投保，每月繳納。\n部分負擔：就醫時依法分擔的費用。\n自費醫療：健保未給付的項目。\n本次擴大補助討論的是「保費」。", sourceIds: ["nhi"] }
	],
	backgroundCharts: [
		{
			kind: "distribution",
			title: "每 5 人，約有 1 位長者",
			headline: "482.4 萬人",
			subtitle: "65 歲以上 · 占戶籍人口 20.79%",
			scope: "2026 年 10 月底戶籍人口 · 總數 23,204,000 人",
			sourceIds: ["population"],
			points: [
				{ label: "0–14 歲", value: 259.5, displayValue: "259.5 萬", share: 11.18, displayShare: "11.18%" },
				{ label: "15–64 歲", value: 1578.5, displayValue: "1,578.5 萬", share: 68.03, displayShare: "68.03%" },
				{ label: "65 歲以上", value: 482.4, displayValue: "482.4 萬", share: 20.79, displayShare: "20.79%" }
			]
		},
		{ kind: "metric", title: "擴大中央補助的新增經費估算", headline: "約 400 億元／年", scope: "行政院估算 · 2026.11.05", sourceIds: ["ey"], points: [{ label: "新增經費", value: 400 }] }
	],
	schemes: [
		{
			title: "65 歲以上長者健保費中央補助",
			state: "三讀通過 · 未公布",
			description: "依老人或其法定扶養義務人最近一年綜合所得未達申報標準，或綜所稅率未達 20% 等條件，由中央全額補助保費。修法目前尚未生效。",
			milestone: "2026.11.06 · 不副署未公布",
			sourceIds: ["vote"],
			steps: [
				{ title: "提案" },
				{ title: "一讀" },
				{ title: "委員會" },
				{ title: "二讀" },
				{ title: "三讀", current: true, detail: "確認法律文字及全案通過。本案於 2026 年 10 月 16 日三讀。", action: "查通過條文與表決紀錄，向提案立委追問公布時程、財源與配套。" },
				{ title: "公布與施行" }
			]
		},
		{ title: "70 歲以上中低收入老人保費補助", state: "現行制度", description: "", sourceIds: ["law"], steps: [] },
		{ title: "地方老人健保費自付額補助", state: "現行制度", description: "", sourceIds: ["law"], steps: [] }
	],
	viewpoints: [
		{ title: "家庭保費負擔", attribution: "國民黨、民眾黨協商發言 · 2026/10/16", text: "主張由中央訂出一致補助，減少戶籍地差異，也減輕替父母繳保費的家庭壓力。", sourceIds: ["vote"] },
		{ title: "補助公平與財源", attribution: "行政院說明 · 2026/11/05", text: "主張依負擔能力安排補助，先照顧弱勢；並要求說清楚財源，保留弱勢長者既有的醫療補助。", sourceIds: ["ey"] },
		{ title: "弱勢醫療保障", attribution: "醫師公會全聯會聲明 · 2026/11/04", text: "反對此次修法，要求先釐清財務評估與醫療資源配置，維持弱勢者部分負擔及自費醫療補助。", sourceIds: ["doctors"] }
	],
	viewpointCharts: [
		{
			kind: "bar",
			title: "立法院表決",
			subtitle: "老人福利法第 22 條再修正動議",
			scope: "出席 99 人 · 2026.10.16",
			sourceIds: ["vote"],
			points: [
				{ label: "贊成", value: 60, displayValue: "60 票" },
				{ label: "反對", value: 39, displayValue: "39 票" }
			]
		}
	],
	documents,
	relatedPolicies: related
};

const otherPages: Card[] = [{ id: "pension", title: "國民年金保費補助", tags: ["經濟扶助"] }, { id: "care", title: "長照服務給付與部分負擔", tags: ["醫療福利"] }, ...related];
export const demoPages = new Map<string, Page>([
	[policy.id, page],
	...otherPages.map((card, index): [string, Page] => [
		card.id,
		{
			schemaVersion: 1,
			policy: card,
			asOf: page.asOf,
			summary: [],
			background: [],
			backgroundCharts: [],
			schemes: [],
			viewpoints: [],
			viewpointCharts: [],
			documents: [],
			relatedPolicies: index < 2 ? [policy] : []
		}
	])
]);

export const focusQuestion: ApiModels["FocusQuestion"] = {
	prompt: "你想了解哪一件事？",
	choices: [
		{ id: "payer", label: "長輩退休後，健保費由誰付" },
		{ id: "progress", label: "65 歲以上免保費，修法進度如何" },
		{ id: "subsidy", label: "目前有哪些健保費補助" }
	]
};
