# Chain-IT design considerations

## Goal

Apply the Chain-IT identity to Rocket.Chat while preserving readable text, clear controls, and usable Light and Dark modes.

## Existing design

The live customization is stored in Rocket.Chat's `theme-custom-css` setting. It defines a Chain-IT palette, Inter-based typography, branded buttons, and surface colors.

Selected existing palette values:

| Color | Value | Role |
| --- | --- | --- |
| Ivory | `#F7F5F3` | Light neutral background |
| White | `#FFFFFF` | Light surfaces and button text |
| Ink | `#1A1A1A` | Dark text and dark background |
| Deep burgundy | `#4A0D1B` | Dark branded surfaces |
| Primary burgundy | `#7A1A2E` | Primary actions |
| Bright burgundy | `#A71D31` | Action hover state |

The existing CSS includes unconditional dark sidebar, navigation, and side-panel colors. Some theme rules also follow the operating system's color preference. These rules require care when Rocket.Chat's explicit theme differs from the operating system's theme.

## Current requested change

Use a white background (`#FFFFFF`) for the conversation and the darker message-hover tone (`#EEE8E5`) for the sidebar and top navigation in Light mode only. The operator also approved the text and icon contrast adjustments needed on these light surfaces.

- Preserve Dark mode and unrelated styling.
- Scope the override to `:root:has(#main-palette-light)`.
- Use dark text and icons, a readable search placeholder, and a rose selection background.
- Use the original burgundy `assets/logo.png` in the Light mode footer and `assets/logo_dark.png` in Dark mode, without a monochrome CSS filter.

## Trial deployment: 20261122

The CSS in [`custom.css`](custom.css) was deployed through the `theme-custom-css` settings API with operator approval. Exact read-back matched the local file.

- CSS SHA-256: `081a1aba86a137be825d550107d03f5fa28404c72fef5b9f40493c07767d2c5d`.
- Previous live CSS: `backups/20261122-084246-before-light-mode.css` (local, ignored by Git).
- Light mode preview passed with light and dark operating-system color preferences.
- A temporary Dark mode selector comparison showed no style changes from the new override. This is not a full visual test of Rocket.Chat's actual Dark mode.
- After a browser reload, the live room showed ivory navigation, sidebar, and room surfaces, dark search text, and a visible footer logo. No preview stylesheet remained.
- Final operator testing is pending. No commit or push was made; this trial was deployed from the uncommitted local file.

To roll back with operator approval, restore only `theme-custom-css` from the saved backup through the settings API, verify exact read-back, and reload the browser. Do not restore a full settings export.

### Navigation separation refinement

After testing the all-ivory trial, the operator requested the message-hover tone for the sidebar and top bar to separate them from the conversation.

- Confirmed message-hover background: `#EEE8E5`.
- Applied this color only to the Light mode sidebar, sidebar rail, and top navigation. The conversation remains `#F7F5F3`; Dark mode rules are unchanged.
- Navigation refinement CSS SHA-256: `e0509e961e5bdf7ab22365d8b1742222de8039c9f302606cfc3d323a9db06b11`.
- Rollback to the all-ivory trial: `backups/20261122-085256-before-navigation-tone.css` (local, ignored by Git).
- Exact API read-back matched the local CSS. The browser initially cached the previous stylesheet; fetching it with cache reload and reloading the room resolved this.
- Live computed backgrounds verified: sidebar and top bar `rgb(238, 232, 229)`, conversation `#F7F5F3`. Search text remains dark.
- No commit or push was made. Operator testing of this refinement is pending.

### White conversation refinement

The operator requested a white discussion pane after testing the darker navigation tone.

- Changed only the Light mode main-content surface and room background to `#FFFFFF`. Sidebar and top navigation remain `#EEE8E5`; Dark mode rules are unchanged.
- White conversation refinement CSS SHA-256: `77c00299cf8922690ab5013c4d0c4957ac5db78472d5c1dd42b9e58a861c26b4`.
- Rollback: `backups/20261122-085535-before-white-conversation.css` (local, ignored by Git).
- Exact API read-back matched the local file. After stylesheet cache refresh and room reload, live computed backgrounds were white for the conversation and `rgb(238, 232, 229)` for the sidebar and top bar.
- No commit or push was made. Operator testing is pending.

### Light mode logo correction

The operator reported that Light mode still used the Dark mode logo. The Light mode footer setting pointed to `assets/logo_dark.png`, and the initial trial used a monochrome filter to make that logo readable.

- Switched only `Layout_Sidenav_Footer` to `assets/logo.png`, the existing burgundy Chain-IT logo. `Layout_Sidenav_Footer_Dark` is unchanged.
- Removed the temporary Light mode logo filter and opacity override from the CSS.
- The selected footer settings are recorded in [`settings.json`](settings.json). This file is not a full settings export and contains no credentials. Both logo assets already exist on the server; they were not changed or exported.
- Current deployed CSS SHA-256: `970595b71df7f6281f96ecd8ec1a2d765a2e8dbdaa0f9e30275faccfe98e4d73`.
- Rollback for the CSS and footer settings: `backups/20261122-085745-before-light-logo.json` (local, ignored by Git). Restore only changed settings with operator approval.
- API read-back verified the CSS and Light mode footer and confirmed the Dark mode footer was unchanged. The live browser loaded `assets/logo.png` with no filter and full opacity.
- No commit or push was made.

## Mandatory design deployment procedure

Follow the [repository deployment policy](../README.md#mandatory-change-tracking-and-deployment-policy): **test, review, commit, push, verify GitHub, then deploy that exact commit**. This is a mandatory manual gate, not an automated deployment script. The uncommitted trials recorded above are historical deviations, not permission to repeat them.

1. Read only the design settings involved and save their current values as a rollback copy outside Git. Never export all settings into the repository.
2. Make the smallest authorized CSS or selected-settings change and review the diff for private data.
3. Preview without publishing the setting. Test Light, Dark, and Auto mode behavior, including a theme that differs from the operating system preference. Check text, icons, and logos for contrast.
4. With explicit approval, commit the reviewed `custom.css` and any changed values in `settings.json`, then push. Require a clean working tree and verify that local `HEAD` matches the live GitHub `main` commit via `git ls-remote`, not just cached `origin/main`.
5. Stop if tests, commit/push approval, a clean tree, or live remote verification are missing. A request to deploy, including a trial or hotfix, does not waive these requirements.
6. With deployment approval, read the exact CSS/settings from the pushed commit using a clean checkout or `git show <commit>:design/<file>`. Apply only the approved settings through Rocket.Chat's API. Never deploy uncommitted file contents.
7. Read back the setting and compare it exactly with the committed value. Reload the browser if necessary and verify the visible result. Record the full deployed commit, CSS hash, affected setting IDs, backup location, and checks in a private deployment manifest.
8. If validation fails, obtain approval before restoring the previous pushed design revision using the preserved backup. Do not restore a full settings export or unrelated settings.

Use date-first `YYYYMMDD` names for any dated backup or deployment record. Never track credentials or a full settings export. A GitHub push alone does not deploy the design.
