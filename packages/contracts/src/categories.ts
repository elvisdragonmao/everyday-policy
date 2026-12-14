/**
 * The policy categories a generated page is filed under, in the order Explore shows them.
 * Change this list to change the categories everywhere: the generation prompt and its JSON schema,
 * the API's validation and Explore's filter chips all read it.
 */
export const policyCategories = ["醫療健康", "社會福利", "勞動就業", "居住交通", "教育文化", "財政經濟", "環境能源", "治理法制", "其他"] as const;

export type PolicyCategory = (typeof policyCategories)[number];

export function isPolicyCategory(value: string): value is PolicyCategory {
	return (policyCategories as readonly string[]).includes(value);
}
