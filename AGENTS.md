# Repository Guidelines

## 產品與資料設計原則

- 日常政策所的目標是「讓沒興趣的人開始接觸公共政策」。讓使用者用自己的話，以語音或文字描述困擾。描述不足以定位政策時，先用簡單的選擇題澄清，再提供具體政策結果。
- 以具體公共政策為搜尋結果、分析頁與相關政策連結的單位。用議題交代生活問題及政策背景。政策卡片應連到可獨立閱讀的具體方案、措施或修法提案。
- 政策頁先提供 TL;DR 與小型封面圖，再用文字、合適的圖表和來源連結呈現背景、方案現狀、各方看法、相關文件與相關公共政策。
- 呈現數據時，區分各方主張、民調、客觀統計、研究結果及立法表決。依資料類型標明來源、日期、涵蓋對象或統計範圍。記名表決應標示為該次立法院表決。整理政策進度時，區分現行方案與研議或修法中的方案，依官方文件標示截至日期和所處階段。

## Commit And PR Guidance

Use Linux kernel/Git-style commit subjects with a concrete area, subsystem, component, directory, package, or file prefix:

```
area: imperative patch summary
sub/sys: imperative patch summary
```

The prefix should name the repository area primarily changed. Prefer specific prefixes such as a directory, package, file, subsystem, or component name.

Do not use generic Conventional Commit prefixes such as `fix:`, `feat:`, `chore:`, `docs:`, or `refactor:` unless they are actual repository areas in this repository. The prefix should describe where the change belongs, not what type of change it is.

Use an imperative verb in the summary after the colon, such as `fix`, `clarify`, `split`, `validate`, `rename`, `remove`, `add`, `update`, `document`, etc. Do not use past tense verbs like `fixed` or `added`.

When a patch spans multiple areas, choose the narrowest common area if one exists. If no clear common area exists, use the primary behavior changed rather than listing multiple unrelated prefixes.

The summary after the colon should briefly describe what the patch does, because it becomes the first line shown in the git changelog. Keep it short, imperative, and specific. Prefer subjects under 72 characters. Use lowercase for the first word after the colon unless it is a proper noun, and do not end the subject with a period.

Examples:

```
storybook: clarify build ownership
web/routes: split route-level chunks
ui/field: fix select menu positioning
server/auth: validate session cookie
githooks.txt: improve the intro section
```

Use a commit body when the reason for the change is not obvious from the diff. Explain why the change is needed, not just what changed.

PRs should describe the changed area, summarize the user-visible or developer-visible impact, list validation commands run, link related issues, and include screenshots for visible web UI changes.

If no validation was run, state that explicitly and explain why. Do not claim to have run commands that were not actually executed.

For UI changes that are not easily captured in a screenshot, describe the visual change and any manual checks performed.
