# Jauge for Android

Android home screen widgets to keep an eye on your AI subscriptions and credits: **Claude** (Pro, Max, Team), **ChatGPT Codex**, **Nous Portal** (Hermes Agent), **OpenRouter** and **OpenCode**.

- **Usage:** 5-hour session, weekly limit, per-model limits, monthly credits, with a countdown to every reset
- **Spend:** Claude extra usage, Codex credits, Nous spend and top-up balance, OpenRouter key budgets, OpenCode prepaid balance
- **Widgets:** resizable from 1×1 to 4×3, transparent with light, dark or automatic text, or with a Material You background
- **Colors:** gauges turn orange at 75 % and red at 90 %
- **Refresh:** every 5 minutes to 4 hours, per provider if you like, manual only, or on Wi-Fi only
- **Languages:** English, French, German, Spanish and Italian, following the system language

Requires Android 12 (API 31) or later.

## Preview

| Overview, light text | Overview, dark text |
| --- | --- |
| ![Overview with light text](docs/previews/overview-light-text.png) | ![Overview with dark text](docs/previews/overview-dark-text.png) |

| Claude | Codex | Nous Portal with background |
| --- | --- | --- |
| ![Claude](docs/previews/claude-light-text.png) | ![Codex](docs/previews/codex-dark-text.png) | ![Nous Portal](docs/previews/nous-background.png) |

These previews are rendered by `WidgetPreviewTest` (Robolectric) from demo data. The thin frames only mark the widget bounds; on a phone, corners are rounded and the optional background follows your wallpaper colors.

## Install

1. On your phone, open the [latest release](https://github.com/Sygix/Jauge/releases/latest) and download `Jauge-vX.Y.Z.apk`.
2. Allow installs from your browser if Android asks, then install.
3. Open Jauge, sign in to your accounts, then add a widget with the Widgets button in the app or a long press on the home screen.

Updates install over the previous version: every APK is signed with the same key.

## Signing in

| Service | Method | What is read |
| --- | --- | --- |
| Claude | OAuth PKCE in the browser with an automatic return to the app, manual code entry as a fallback | `api.anthropic.com/api/oauth/usage` and `/api/oauth/profile` |
| ChatGPT Codex | OAuth PKCE in the browser (local port 1455) or device code | `chatgpt.com/backend-api/wham/usage` |
| Nous Portal | Device code | `portal.nousresearch.com/api/oauth/account` |
| OpenRouter | Browser PKCE or an existing API key | `openrouter.ai/api/v1/key`, optional `/api/v1/credits` |
| OpenCode | Console device code or an existing API key | `opencode.ai/zen/go/v1/usage`, or Console `/api/go/status`, `/api/billing/status` and `/api/usage/summary?range=30d` |

### Credentials

- Tokens and API keys are encrypted in the app vault with an AES-GCM key from Android Keystore.
- They are sent only to their own provider, for authentication and usage reads.
- Cloud backup is disabled, and Jauge only talks to the services above.

### Provider notes

<details>
<summary>Claude and ChatGPT Codex</summary>

- While a browser sign-in is pending, a "Signing in…" notification keeps the app alive long enough to receive the answer on `localhost`.
- For Codex with a device code, ChatGPT may ask you to enable device code authorization in its security settings.

</details>

<details>
<summary>OpenRouter</summary>

- Browser sign-in creates a dedicated key. Its spend and budget describe that key, not the other keys your tools use. To follow an existing key, paste it.
- The account-wide credit balance is optional and requires a management key. Ordinary inference keys and browser-created keys work without it.
- Daily free-request counters are shown only when OpenRouter returns them, and reset at midnight UTC.

</details>

<details>
<summary>OpenCode</summary>

- **Go keys** read the 5-hour, weekly and monthly quotas.
- **Console browser sessions** also read the prepaid balance, and show rolling 30-day spend for pay-as-you-go accounts without a subscription.
- **Console API keys** need read access to Usage and Billing, and an accessible workspace. Inference-only keys may not expose these reads.
- A missing balance does not discard valid Go quotas.
- Free models do not expose a supported remaining-quota counter, and Jauge does not estimate one from local token logs.
- The Go and Go Plus labels come from the current `product` the provider returns, not from a scheduled renewal or the quota size. Pay-as-you-go accounts without active Go access are labeled Zen. If the product is missing or unknown, usage stays available and the label stays empty.

</details>

## Refresh

- Each provider follows the default interval, uses its own, or turns automatic refresh off.
- Opening the app refreshes the providers with automatic refresh enabled. The refresh buttons in the app and widgets always work.
- Android may delay background refresh in battery saver or Doze. A periodic recovery task restores it if it stops.
- If a refresh fails, the widget keeps the last values and shows a warning icon. An hourglass marks the countdown to a reset.

## Development

Built with Kotlin, Jetpack Compose (app), Glance (widgets), WorkManager, OkHttp and DataStore. From this directory:

```sh
./gradlew testDebugUnitTest assembleDebug
```

`testDebugUnitTest` covers the API parsers, new-provider HTTP requests and translations, and renders every widget at every size into `app/build/widget-previews/`, including size matrices for all-provider overviews and balance-only states to catch clipped layouts.

Releases: pushing a signed `vX.Y.Z` tag runs `.github/workflows/release.yml`, which builds the signed APK in the `production` environment and publishes it on the Releases page.

## Disclaimer

Jauge is not affiliated with Anthropic, OpenAI, Nous Research, OpenRouter or OpenCode. It uses public authentication flows and usage endpoints, including the OAuth clients used by the official command line tools. Some endpoints are undocumented: they can change without notice, and using them from a third-party tool is subject to each service's terms. Jauge only reads usage, it never sends model requests.

## License

AGPL-3.0-or-later, see [LICENSE](../LICENSE).
