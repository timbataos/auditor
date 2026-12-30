# Auditor 1.3.0 – owner test (about 15 minutes, Windows Chrome)

## Upgrade from 1.2.0
1. Find the folder Chrome loads now: `chrome://extensions` → Auditor → **Details** → "Loaded from".
2. Copy that folder somewhere safe (your way back).
3. Unzip `auditor-chrome-1.3.0.zip`. Copy everything inside its `auditor-chrome` folder **into the folder from step 1**, replacing files.
4. Click the reload arrow on the Auditor card. The version should read 1.3.0.
5. Reload any page you will record.

Do not click **Remove** and do not load from a new folder: either one loses access to your old recordings.

**Roll back:** copy the saved files back into the same folder and reload. Recordings made with 1.3.0 still open in 1.2.0, without the new fields.

## Test on a test system, not live customer data
| # | Do | Expect |
|---|----|--------|
| 1 | Open an old 1.2 recording | It opens and exports |
| 2 | Start recording with the microphone | Toolbar says **Mic on** |
| 3 | Start another recording with the microphone muted and wait 30 s | **Mic silent?** appears, then clears when you unmute (after you have spoken, it waits 3 minutes) |
| 4 | Click **Draw**, draw, press **Enter** | "Marker #1 saved" |
| 5 | Draw, then press F5 before saving | The drawing is saved as a marker |
| 6 | Draw, then click **Pause** | Marker saved, then paused |
| 7 | Move the toolbar, click **‹**, open another page | Same place, still small |
| 8 | On an Odoo form, use **Element** on a button | Marker shows model, record id, button name |
| 9 | Try Ctrl+Shift+1…4; set Mark/Pause/Stop in Shortcuts | They work while Chrome has focus |
| 10 | Talk in Lithuanian and English for a few minutes, click **Stop** | Transcript appears; **Checks before export** lists gaps, if any |
| 11 | Set a category and project name, export | ZIP has `findings.md`, `manifest.json`, before/after pictures |
| 12 | Black out part of one marker, export again | That marker's before/after pictures are gone |

## Not tested here (only you can)
- Real tab capture, a real microphone, real keyboard shortcuts and Windows. Automated tests ran in headless Linux Chromium with a synthetic tab picture and Chrome's fake microphone.
- A real Odoo screen: the Odoo ids were tested on a mock address.
- The silence and "sound with no words" limits are estimates. Tell me if they warn too often or too late.
- Long recordings (an hour or more).
