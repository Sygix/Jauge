# Contributing to Jauge

Thanks for your interest in Jauge.

## How to contribute

Contributions go through issues and discussions:

- **Bug reports and feature requests:** use [the issue forms](https://github.com/Sygix/Jauge/issues/new/choose). Please search the existing issues first.
- **Questions and ideas to discuss:** use [GitHub Discussions](https://github.com/Sygix/Jauge/discussions).
- **Security problems:** report them privately, see [SECURITY.md](SECURITY.md).

Never include personal data such as email addresses, account names, tokens, authorization codes or raw API responses in an issue, a discussion or a log excerpt.

## Pull requests

Pull requests are reserved for the repository collaborators. Pull requests from outside contributors are not reviewed or merged, so please do not send patches: open an issue or a discussion describing the problem or the idea instead.

## Translations

The app ships in English, French, German, Spanish and Italian. It follows the system language and falls back to English when no supported language matches, with no in-app language selector. Strings live in `android/app/src/main/res/values/strings.xml` (English fallback) and the corresponding `values-fr`, `values-de`, `values-es` and `values-it` directories. To suggest a new language, open a feature request.

## Releasing Jauge

The required `test` check covers both the Android and CLI jobs. They run in parallel on pull requests and on `main`.

- **Android:** push a signed `vX.Y.Z` tag. `release.yml` builds and signs the APK in `production` and marks it as GitHub Latest. Android version codes and existing tags stay on the same sequence.
- **CLI:** from `cli/`, run `bun --no-env-file --config=/dev/null run version:set X.Y.Z` with the next stable version and commit all three manifests with the plugin changes. `package.json` gives the OpenCode version. Claude Code and Codex read their respective `plugin.json`. Leave the root marketplace unversioned. CI rejects mismatched or decreasing versions and plugin changes without a bump.
- On merge, `test.yml` publishes the tested archive and checksum when the CLI version changes. It creates the Claude-compatible `jauge--vX.Y.Z` tag at the tested commit. Pull requests only build and verify the artifact. The publish job has no Android signing secrets. If publication fails, check whether the tag or a draft already exists before rerunning the failed job.

## License

Jauge is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE). You are free to fork the project under its terms.
