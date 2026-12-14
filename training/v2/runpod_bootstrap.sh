#!/usr/bin/env bash
set -euo pipefail

# Bootstrap a fresh Runpod PyTorch GPU pod for ChimpBench v11 (d1-Omni + Ladybug World Model + Bio-Plasticity).
# Usage: bash training/v2/runpod_bootstrap.sh

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_DIR"

echo "=== 1. GPU & System Check ==="
nvidia-smi || true

echo "=== 2. Install Node 22 + pnpm (if missing) ==="
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v22.* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
corepack enable || true
npm install -g pnpm@8.15.9 >/dev/null 2>&1 || true
node -v
pnpm -v

echo "=== 3. Install JS/TS deps ==="
pnpm install --frozen-lockfile

echo "=== 4. Install Python v11 deps (ladybug, transformers, safetensors, endor) ==="
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi

# Use container's CUDA PyTorch Python directly if available, else create venv
PY_BIN="$(command -v python3)"
echo "Using Python: $PY_BIN ($($PY_BIN --version))"
$PY_BIN -m pip install -q --break-system-packages --upgrade "ladybug>=0.23.0" "transformers>=4.49.0" "safetensors>=0.4.5" "accelerate>=1.0.0" "huggingface_hub>=0.27.0" "endor>=0.9.0" "einops" "sentencepiece"

echo "=== 5. Verify CUDA + Ladybug + v11 Python/TS suites + CPU campaign smoke ==="
$PY_BIN -c "import torch, ladybug, transformers; print('cuda:', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'cpu', 'ladybug:', ladybug.__version__ if hasattr(ladybug,'__version__') else 'ok', 'transformers:', transformers.__version__)"
$PY_BIN -m unittest training/v2/test_v11_framework.py training/v2/test_v8_ladybug.py training/v2/test_v2_trainer.py -v
pnpm exec tsx --test tests/v11-framework.test.ts tests/v2-vec-env.test.ts tests/v2-legal-menu.test.ts tests/v2-packet-tensor.test.ts
$PY_BIN docs/research/bio-signaling/verify_constellation.py
$PY_BIN training/v2/autoresearch_v11.py --smoke-cpu --out-dir /tmp/v11-bootstrap-smoke
if [[ "${RUN_2B_PARITY:-0}" == "1" ]]; then
  echo "=== 6. Run d1-Omni-2B GPU parity self-test ==="
  $PY_BIN training/v2/test_2b_gpu_parity.py --device cuda --batch-size 8
fi

echo "=== Bootstrap complete! Ready for autoresearch_v11.py ==="
