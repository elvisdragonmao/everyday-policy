const generationCommand = /^(?:請(?:你)?)?(?:(?:現在|直接|先|幫我|幫忙)\s*){0,4}(?:生成|整理|產生)(?:一個|一頁|一份)?(?:分析|分析頁|頁面|內容)?[。！!?？\s]*$/;
const placeholderTopic = /^(?:待確認|待釐清|未確認|未指定|尚未明確|不明確)(?:的)?(?:政策)?(?:議題|問題|主題|分析)?[。！!?？\s]*$/;

export function isGenerationCommand(text: string) {
	return generationCommand.test(text.trim().normalize("NFKC"));
}

export function hasPolicyTopic(text: string) {
	const value = text.trim().normalize("NFKC");
	return Boolean(value) && !isGenerationCommand(value) && !placeholderTopic.test(value) && !/^(?:政策議題|公共政策分析|政策分析|議題分析)[。！!?？\s]*$/.test(value);
}
