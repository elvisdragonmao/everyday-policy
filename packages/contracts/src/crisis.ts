/**
 * The two axes every 人生慘局卡 (crisis card) is filed under, and the kinds of remedy on its back.
 * The screening and card prompts, their JSON schemas, the API and the remedy catalog
 * (packages/crawler/src/crawler/data/remedies.json, whose `domains` use `lifeDomains`) all read these lists.
 */
export const lifeDomains = ["職場勞動", "居住租屋", "消費購物", "醫療健康", "教育校園", "交通運輸", "家庭照顧", "數位網路", "環境生活", "人身與平等權益", "旅遊休閒", "公共服務"] as const;

export type LifeDomain = (typeof lifeDomains)[number];

/** Why the trouble happened: the card's second axis. */
export const crisisTypes = {
	A: "花了錢，卻什麼都沒得到",
	B: "明明沒做錯，倒楣的卻是我",
	C: "人生突然被按下暫停鍵",
	D: "有人拿著權力欺負我",
	E: "我被規則拒之門外",
	F: "我的生活被別人入侵了",
	G: "一個疏忽，代價大到難以承受",
	H: "我遇到了個人無法解決的問題"
} as const;

export type CrisisType = keyof typeof crisisTypes;
export const crisisTypeCodes = Object.keys(crisisTypes) as CrisisType[];

/** When and how a remedy helps: before, to stop the loss, to get it back, to support, or to change the system. */
export const solutionTypes = ["預防型", "止損型", "補救型", "支持型", "改善型"] as const;

export type SolutionType = (typeof solutionTypes)[number];
