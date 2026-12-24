# pulse

`pulse` shows how much you use AI coding agents and what that usage costs.
It reads local usage logs from Claude Code, Codex, OpenCode, Pi, and DSH.
It reports tokens, requests, cache hit rates, and USD cost by day, month, model, project, or harness.

`pulse` is read-only. It never writes to, moves, or deletes your agent data files.
It also works with no account and no network access.

## Install

Download the archive for your platform from [GitHub Releases](https://github.com/SphericalKat/pulse/releases):

| Platform | Asset |
| --- | --- |
| macOS on Apple Silicon | `pulse-<version>-macos-arm64.tar.gz` |
| Linux on x86-64 | `pulse-<version>-linux-x86_64.tar.gz` |
| Linux on arm64 | `pulse-<version>-linux-arm64.tar.gz` |

Verify and extract the archive, then put the binary on your `PATH`:

```sh
sha256sum -c pulse-<version>-<target>.tar.gz.sha256
tar -xzf pulse-<version>-<target>.tar.gz
mkdir -p ~/.local/bin
install -m 755 pulse ~/.local/bin/pulse
pulse --version
```

On macOS, use `shasum -a 256 -c` instead of `sha256sum -c`.

## Build from source

You need Blood `0.0.22` from the [Blood releases](https://github.com/anomalyco/blood/releases/tag/v0.0.22).
On Linux, you also need Clang 16 or newer.

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check
blood test
blood build pulse.main -o pulse
./pulse --help
```

To build a release archive:

```sh
./scripts/package.sh 0.1.0 macos-arm64
```

The archive and its `.sha256` file go into `dist/`.

## Use

```sh
pulse today             # Usage for today (UTC)
pulse daily             # Usage by day (default)
pulse monthly           # Usage by month
pulse models            # Usage by model
pulse projects          # Usage by project
pulse harnesses         # Usage by harness
pulse watch             # Live dashboard (alias: pulse tui)
pulse daily --json      # Machine-readable output
```

Filter any summary with `--harness`, `--since`, `--until`, `--project`, or `--model`:

```sh
pulse daily --harness codex --since 2026-01-01 --until 2026-01-31
pulse models --project my-app --json
```

Harness names are `claude`, `codex`, `opencode`, `pi`, and `dsh`.

In `pulse watch`, use `1` to `5` or `Tab` to change views, `j` and `k` to move through rows, `r` to refresh, and `q` to quit.

## License

MIT. See [LICENSE](LICENSE).
