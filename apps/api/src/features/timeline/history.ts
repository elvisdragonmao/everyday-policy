/**
 * A law's history (全國法規資料庫 LawHistories): numbered entries such as
 * 「1.中華民國八十三年一月十一日總統（83）華總（一）義字第 0165 號令制定公布全文 64 條」, each with the
 * promulgation date and often the date it took effect (「並自公布日施行」, 「發布定自九十二年一月一日施行」).
 * It has no 三讀 dates. Dates are 民國 years in Chinese numerals; a card may state a date only if it is one
 * of the dates found here.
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
const rocDatePattern = new RegExp(`(?:中華民國)?(${numeral})年(${numeral})月(${numeral})日`, "g");

/** Every 民國 date in a text, as ISO dates (YYYY-MM-DD), in order of appearance, without duplicates. */
export function rocDates(text: string): string[] {
	const found: string[] = [];
	for (const match of text.replace(/\s+/g, "").matchAll(rocDatePattern)) {
		const [year, month, day] = [chineseNumber(match[1]!), chineseNumber(match[2]!), chineseNumber(match[3]!)];
		if (year === null || month === null || day === null || month < 1 || month > 12 || day < 1 || day > 31) continue;
		const iso = `${year + 1911}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
		if (!found.includes(iso)) found.push(iso);
	}
	return found;
}

export type HistoryEntry = { no: number; text: string; dates: string[] };

/** The numbered entries of a LawHistories text, each with its text on one line and the dates it names. */
export function historyEntries(history: string): HistoryEntry[] {
	const entries: HistoryEntry[] = [];
	for (const part of history.split(/(?:^|\n)(?=\d+\.)/)) {
		const match = /^(\d+)\.([\s\S]*)$/.exec(part.trim());
		if (!match) continue;
		const text = match[2]!.replace(/\s+/g, "");
		entries.push({ no: Number(match[1]), text, dates: rocDates(text) });
	}
	return entries;
}
