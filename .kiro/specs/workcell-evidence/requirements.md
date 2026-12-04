# Workcell evidence review

Kiro CLI 3.8.1 reviewed three proposed acceptance cases on 4 December 2026. The prompt and model response are preserved beside this note. The response was reviewed before implementation.

1. Replacing a tool with another unit of the same nominal capacity invalidates a load assertion tied to the previous tool ID. Preserve the still-valid software checks.
2. Report a controller result and the independent observation of the task separately. A current observation of the wrong destination establishes a failed placement. An absent observation leaves the placement unknown.
3. The observation's entire timing interval must fall within the permitted observation window, accounting for uncertainty. A recent sample captured before the relevant operation cannot establish the result.

The model used “FAIL” for a missing observation. The test that expects a confirmed task fails in that situation, while the task itself is unknown. The blanket suggestion that controller success is necessary also does not apply to read-only observation tasks. These distinctions are encoded in the reference tests.
