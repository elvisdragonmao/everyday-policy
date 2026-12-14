/**
 * 每日一政策: the four question types and the policy statuses a question is filed under. The generation
 * prompt, its JSON schema, the checks and the API all read these lists. Life domains are `lifeDomains`
 * (crisis.ts), the same twelve as 人生慘局卡.
 */
export const quizTypes = {
	A: "日常困境型",
	B: "權益認知型",
	C: "價值取捨型",
	D: "角色代入型"
} as const;

export type QuizType = keyof typeof quizTypes;
export const quizTypeCodes = Object.keys(quizTypes) as QuizType[];

/**
 * Where a policy stands. Only 現行 and 已通過未施行 are rules people can rely on; the rest must never be
 * written as a right people already have.
 */
export const policyStatuses = ["現行", "已通過未施行", "草案", "提案", "討論中", "已廢止"] as const;

export type PolicyStatus = (typeof policyStatuses)[number];
