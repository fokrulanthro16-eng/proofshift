# ProofShift

Crash-durable overnight multi-agent unit-test hardening runner built on Future AGI Omega (`1.9.0`), Sonar Tirion CLI, local Ollama (`qwen2.5-coder:7b`), deterministic single-line mutation testing, and SonarQube Cloud risk discovery.

## Prerequisites (Windows 11)

- Node.js `>= 22.18.0` (`"type": "module"`)
- Git
- Ollama with `qwen2.5-coder:7b` (`ollama pull qwen2.5-coder:7b`)
- Future AGI Omega CLI (`npm.cmd i -g @future-agi/omega`)
- Sonar Tirion CLI (`tirion --version` / `tirion doctor`)

## Setup

1. Install dependencies in `proofshift`:

   ```powershell
   npm.cmd install
   ```

2. Clone or point to a TypeScript + Vitest target repository in `.env`:

   ```powershell
   Copy-Item .env.example .env
   ```

   Edit `.env`:

   ```env
   SONAR_TOKEN=<your-sonarqube-cloud-token>
   SONAR_PROJECT_KEY=<your-project-key>
   SONAR_ORG=<your-sonar-org>
   TARGET_REPO_PATH=./target-repo
   OMEGA_MODEL=ollama:qwen2.5-coder:7b
   CYCLE_INTERVAL_MINUTES=20
   ```

   Install and verify tests in the target repository:

   ```powershell
   cd target-repo
   npm.cmd install
   npm.cmd test
   cd ..
   ```

## Usage

### Run the 6.5-hour unattended night shift

```powershell
npm.cmd start -- --duration-hours=6.5
```

### Run the 2-file fast verification demo

With live SonarQube Cloud API:

```powershell
npm.cmd start -- --demo-fast
```

With local Vitest coverage JSON fallback:

```powershell
npm.cmd start -- --demo-fast --local-coverage-fallback
```

### Verify the SHA-256 hash-chained audit log

```powershell
npm.cmd run verify-log
```

## Pull-the-Plug Crash Recovery Test

1. Start a run:

   ```powershell
   npm.cmd start -- --demo-fast --local-coverage-fallback
   ```

2. Press `Ctrl+C` (`SIGINT`) while a file is being processed. ProofShift flushes `runs/checkpoint.json`, `runs/omega-durable-runs.json`, and `runs/night-shift.log` atomically.
3. Run the exact same command again:

   ```powershell
   npm.cmd start -- --demo-fast --local-coverage-fallback
   ```

   ProofShift prints `[SYSTEM] [RESUME] Resuming from checkpoint: skipping X completed files, continuing <file> at step <activeStep>`, records the kill/resume timestamps in `runs/morning-report.html` and `runs/morning-report.md`, and finishes without repeating completed files.

## Development Checks

```powershell
npx.cmd tsc --noEmit
npm.cmd test
```

## Generated Artifacts (`runs/`)

- `runs/checkpoint.json` — atomic step-level progress and restart timeline
- `runs/omega-durable-runs.json` — Omega `FileDurableRunStore` state
- `runs/omega-memory.json` — Omega `FileMemoryStore` repo conventions and rejected weak-test lessons
- `runs/night-shift.log` — SHA-256 hash-chained audit log
- `runs/morning-report.md` and `runs/morning-report.html` — self-contained dark-mode morning summary
