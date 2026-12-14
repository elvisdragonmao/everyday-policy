/**
 * A law's history (全國法規資料庫 LawHistories): numbered entries such as
 * 「1.中華民國八十三年一月十一日總統（83）華總（一）義字第 0165 號令制定公布全文 64 條」, each with the
 * promulgation date and often the date it took effect (「並自公布日施行」, 「發布定自九十二年一月一日施行」).
 * Each numbered entry is a separate event with its own dated actions.
 */

const digits: Record<string, number> = { 〇: 0, 零: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** A number in Chinese numerals up to the hundreds (一百零四, 八十三, 十二), or in ASCII digits. */
export function chineseNumber(text: string): number | null {
	if (/^\d+$/.test(text)) return Number(text);
	let total = 0;
	let current = 0;
	for (const char of text) {
		if (char in digits) current = digits[char]!;
		else if (char === "十") {
			total += (current || 1) * 10;
			current = 0;
		} else if (char === "百") {
			total += (current || 1) * 100;
			current = 0;
		} else return null;
	}
	return total + current;
}

const numeral = "[〇零一二兩三四五六七八九十百\\d]+";
const datePattern = new RegExp(`(中華民國|民國|西元)?(${numeral})年(${numeral})月(${numeral})日|(\\d{4})-(\\d{2})-(\\d{2})`, "g");

function isoDate(match: RegExpMatchArray): string | undefined {
	const [, era, yearText, monthText, dayText, isoYear, isoMonth, isoDay] = match;
	const year = chineseNumber((yearText ?? isoYear)!);
	const month = chineseNumber((monthText ?? isoMonth)!);
	const day = chineseNumber((dayText ?? isoDay)!);
	if (!year || !month || !day || month > 12 || day > 31) return;
	const roc = yearText !== undefined && (era === "中華民國" || era === "民國" || (!era && year < 1911));
	const value = `${year + (roc ? 1911 : 0)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
	const parsed = new Date(value);
	if (Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value) return value;
}

/** All calendar dates written in the text, in their order of appearance. */
export function rocDates(text: string): string[] {
	return [...new Set([...text.replace(/\s+/g, "").matchAll(datePattern)].flatMap(match => isoDate(match) ?? []))];
}

export type EventDates = { passed: string[]; promulgated: string[]; effective: string[] };

function eventDates(text: string, officialDocument = false): EventDates {
	const dates: Record<keyof EventDates, Set<string>> = { passed: new Set(), promulgated: new Set(), effective: new Set() };
	const matches = [...text.matchAll(datePattern)];
	let promulgated: string | undefined;
	for (const [index, match] of matches.entries()) {
		const date = isoDate(match);
		if (!date) continue;
		const suffix = text.slice(match.index! + match[0].length, matches[index + 1]?.index);
		const clause = suffix.split(/[。；;！？，,]/, 1)[0]!;
		if (/^(?:(?:由)?總統[^。；;！？，,]*?令)?(?:制定|修正|增訂|刪除|廢止)?公布/.test(clause)) {
			promulgated = date;
			dates.promulgated.add(date);
		}
		if (/^(?:起)?(?:施行(?!細則)|生效)/.test(clause)) dates.effective.add(date);
		if (officialDocument && /^(?:經|由)?(?:立法院)?三讀通過/.test(clause)) dates.passed.add(date);
		if (/自(?:本法)?公布(?:之)?日(?:起)?施行/.test(suffix) && promulgated) dates.effective.add(promulgated);
	}
	return { passed: [...dates.passed], promulgated: [...dates.promulgated], effective: [...dates.effective] };
}

export type HistoryEntry = { no: number; text: string; dates: string[]; eventDates: EventDates };

/** Each event retains its original text, with typed dates extracted from its own entry. */
export function historyEntries(history: string): HistoryEntry[] {
	const entries: HistoryEntry[] = [];
	for (const part of history.split(/(?:^|\n)[^\S\n]*(?=\d+\.)/)) {
		const match = /^(\d+)\.([\s\S]*)$/.exec(part.trim());
		if (!match) continue;
		const text = match[2]!.replace(/\s+/g, "");
		entries.push({ no: Number(match[1]), text, dates: rocDates(text), eventDates: eventDates(text) });
	}
	return entries;
}

/** A cited paragraph must name the law and explicitly identify the selected promulgation. */
export function corroboratingDates(documents: string[], lawName: string, entry: HistoryEntry | undefined): EventDates {
	const dates: EventDates = { passed: [], promulgated: [], effective: [] };
	if (!entry?.eventDates.promulgated.length) return dates;
	for (const document of documents) {
		for (const paragraph of document.split(/\n\s*\n/)) {
			const text = paragraph.replace(/\s+/g, "");
			if (!text.includes(lawName.replace(/\s+/g, ""))) continue;
			const found = eventDates(text, true);
			if (found.promulgated.length !== 1 || !entry.eventDates.promulgated.includes(found.promulgated[0]!)) continue;
			dates.promulgated.push(...found.promulgated);
			dates.passed.push(...found.passed);
			dates.effective.push(...found.effective);
		}
	}
	return dates;
}
