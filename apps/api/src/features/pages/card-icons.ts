import { icons } from "@phosphor-icons/core";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const weights = ["regular", "bold", "fill", "duotone", "light", "thin"] as const;
const require = createRequire(import.meta.url);
export const iconRoot = dirname(dirname(require.resolve("@phosphor-icons/core/assets/regular/acorn.svg")));
export const iconFiles = new Map(weights.map(weight => [weight, new Set(readdirSync(join(iconRoot, weight)))]));
export const iconFile = (name: string, weight: (typeof weights)[number]) => (weight === "regular" ? `${name}.svg` : `${name}-${weight}.svg`);

// English tags come with Phosphor. Map policy language to concrete subjects before ranking.
const subjects = [
	["心理 精神 諮商 情緒 憂鬱 焦慮", "brain chat-circle heart"],
	["健康 醫療 看病 醫院 健保 醫師", "stethoscope first-aid-kit hospital heartbeat"],
	["藥物 藥品 用藥", "pill prescription"],
	["牙齒 牙醫", "tooth"],
	["身障 無障礙 長照 照護 高齡 長者 輪椅", "wheelchair wheelchair-motion hand-heart"],
	["育兒 幼兒 托育 生育 嬰兒 小孩 兒童", "baby baby-carriage"],
	["家庭 父母 親子", "users-three house"],
	["租屋 租金 住宅 房屋 房價 居住 社宅", "house-line key buildings"],
	["交通 運輸 通勤 公車 客運", "bus train ticket"],
	["鐵路 捷運 火車 高鐵", "train train-regional"],
	["單車 自行車 腳踏車", "bicycle"],
	["汽車 停車", "car"],
	["教育 大學 學校 學生 學費 畢業", "graduation-cap books student"],
	["工作 就業 失業 勞工 職場", "briefcase factory"],
	["工傷 職災 工安 工地", "hard-hat warning factory"],
	["薪資 加班 工資 時薪", "clock wallet"],
	["退休 儲蓄 年金", "piggy-bank bank"],
	["補助 津貼 給付 補貼 撥款", "hand-coins wallet coins"],
	["預算 經費 分配 支出", "chart-pie bank coins"],
	["所得 收入 金額 金錢 費用", "wallet coins money"],
	["稅金 報稅 稅務", "receipt calculator"],
	["法律 法規 司法 權益", "scales gavel"],
	["政府 機關 行政", "building-office bank"],
	["選舉 投票", "check-square megaphone"],
	["再生能源 電力 用電 發電", "lightning solar-panel wind"],
	["環境 環保 減碳 氣候", "plant recycle tree"],
	["農業 農民 農作", "farm plant grains"],
	["食物 食品 餐飲", "fork-knife bowl-food"],
	["網路 數位 資訊", "wifi-high laptop"],
	["安全 保護 隱私", "shield-check lock"],
	["災害 防災 警告", "warning siren"],
	["日期 日曆 期限 天數 月份", "calendar-blank calendar-check"],
	["時間 時間軸 期間 小時", "clock hourglass"],
	["申請 文件 表格", "file-text clipboard-text"],
	["資格 證件 身分", "identification-card user-check"],
	["審核 審查 核准", "magnifying-glass check-circle"],
	["電話 專線 聯絡", "phone-call"],
	["人口 人數 人物 人員", "person users"],
	["地區 縣市 地圖 地點", "map-pin map-trifold"],
	["流程 步驟 箭頭", "arrow-right path"]
].map(([terms, names]) => ({ terms: terms!.split(" "), names: names!.split(" ") }));

const metadata = new Map<string, { tags: readonly string[]; categories: readonly string[] }>();
for (const icon of icons) metadata.set(icon.name, icon);
const catalog = [...iconFiles.get("regular")!]
	.filter(file => file.endsWith(".svg"))
	.sort()
	.map(file => {
		const name = file.slice(0, -4);
		const meta = metadata.get(name);
		const tags = [...(meta?.tags ?? []), ...(meta?.categories ?? [])].map(tag => tag.toLowerCase());
		return { name, tags, weights: weights.filter(w => iconFiles.get(w)!.has(iconFile(name, w))) };
	});

export function searchIcons(keyword: string, limit = 10, offset = 0) {
	const query = keyword
		.slice(0, 160)
		.normalize("NFKC")
		.replace(/([a-z])([A-Z])/g, "$1-$2")
		.trim()
		.toLowerCase();
	const terms = query.split(/[^a-z0-9-]+/).filter(Boolean);
	const matches = new Map<string, number>();
	for (const group of subjects) {
		const at = Math.min(...group.terms.map(term => query.indexOf(term)).filter(index => index >= 0));
		if (Number.isFinite(at)) group.names.forEach((name, i) => matches.set(name, Math.max(matches.get(name) ?? 0, 100 - i - Math.min(at, 60))));
	}
	const ranked = catalog
		.map(icon => {
			const { name, tags } = icon;
			let score = matches.get(name) ?? 0;
			if (!query) score = 1;
			if (name === query) score = 1000;
			for (const term of terms) score += name === term ? 150 : name.startsWith(term + "-") ? 60 : name.includes(term) ? 30 : tags.includes(term) ? 20 : 0;
			return { icon, score };
		})
		.filter(item => item.score > 0)
		.sort((a, b) => b.score - a.score);
	return { total: ranked.length, icons: ranked.slice(offset, offset + limit).map(({ icon }) => ({ ...icon, tags: icon.tags.slice(0, 6) })) };
}
