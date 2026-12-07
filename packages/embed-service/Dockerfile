# The embedding sidecar: Qwen3-Embedding-0.6B via sentence-transformers, POST /embed -> vector(1024).
# Built from the uv image so installs come straight from uv.lock (reproducible). Build context is
# this package directory (compose: `build: packages/embed-service`).
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    # Keep the Hugging Face cache at a fixed path so the weights baked in below are found at runtime.
    HF_HOME=/opt/hf-cache \
    # Serve on all interfaces so other compose services (the app) can reach it on the internal network.
    EMBED_HOST=0.0.0.0 \
    EMBED_PORT=8000

WORKDIR /app

# Dependencies first (incl. the `model` extra: torch + sentence-transformers) so this heavy layer
# caches across source changes.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-install-project --extra model

# Then the service code, and install the project itself.
COPY src ./src
RUN uv sync --frozen --extra model

# Bake the model weights into the image (~1.2GB download happens here, at build time) so a container
# starts fast and offline — the first /embed is an encode, not a download. Needs network at build.
RUN uv run --extra model python -c "from embed_service.embedder import get_embedder; get_embedder()"

EXPOSE 8000
CMD ["uv", "run", "--extra", "model", "embed-service"]
