FROM debian:bookworm-slim AS whisper-build

ARG WHISPER_CPP_VERSION=v1.8.4
ARG WHISPER_CPP_COMMIT=9386f239401074690479731c1e41683fbbeac557

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential ca-certificates cmake git \
 && git -c advice.detachedHead=false clone --quiet --depth 1 --branch "${WHISPER_CPP_VERSION}" \
      https://github.com/ggml-org/whisper.cpp.git /src/whisper.cpp \
 && test "$(git -C /src/whisper.cpp rev-parse HEAD)" = "${WHISPER_CPP_COMMIT}" \
 && cmake -S /src/whisper.cpp -B /src/whisper.cpp/build \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=OFF \
      -DWHISPER_BUILD_TESTS=OFF \
      -DWHISPER_BUILD_EXAMPLES=ON \
      -DWHISPER_BUILD_SERVER=OFF \
      -DGGML_NATIVE=OFF \
 && cmake --build /src/whisper.cpp/build --config Release --target whisper-cli --parallel 2 \
 && install -D -m 0755 /src/whisper.cpp/build/bin/whisper-cli /out/bin/whisper-cli \
 && rm -rf /var/lib/apt/lists/*

FROM debian:bookworm-slim AS media-assets

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl \
 && install -d -m 0755 /out/models/rnnoise \
 && curl --fail --location --retry 3 \
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en.bin' \
      -o /out/models/ggml-base.en.bin \
 && printf '%s  %s\n' \
      'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002' \
      /out/models/ggml-base.en.bin | sha256sum --check \
 && test "$(stat -c '%s' /out/models/ggml-base.en.bin)" = '147964211' \
 && curl --fail --location --retry 3 \
      'https://raw.githubusercontent.com/GregorR/rnnoise-models/3eee541a283fd3b8f81b85b1748e3b9ccbefa04d/somnolent-hogwash-2018-09-01/sh.rnnn' \
      -o /out/models/rnnoise/std.rnnn \
 && printf '%s  %s\n' \
      '70bb6685eb0c2a1d18e2918dca3fbfbd39317010b1802eb1b6ea73a92f3fdec0' \
      /out/models/rnnoise/std.rnnn | sha256sum --check \
 && curl --fail --location --retry 3 \
      'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite' \
      -o /out/models/selfie_multiclass_256x256.tflite \
 && printf '%s  %s\n' \
      'c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0' \
      /out/models/selfie_multiclass_256x256.tflite | sha256sum --check \
 && rm -rf /var/lib/apt/lists/*

FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.358
ARG CODEX_VERSION=0.180.0

LABEL com.sulla.agent.transport-version="2"
# This image's sulla CLI honours a per-session SULLA_AGENT_SESSION_DIR under
# /run/secrets/sulla-ws/, so agents can share one workspace container.
LABEL com.sulla.agent.shared-workspace="1"

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      attr bash build-essential ca-certificates curl ffmpeg fonts-dejavu-core git jq libseccomp2 openssh-client \
      python3 python3-pip python3-venv tini util-linux \
 && npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && rm -rf /var/lib/apt/lists/* /root/.npm

COPY --from=whisper-build /out/bin/whisper-cli /opt/sulla-media/bin/whisper-cli
COPY --from=media-assets /out/models /opt/sulla-media/models
COPY services/sulla-agent/media/requirements.lock /tmp/sulla-media-requirements.lock
COPY --chmod=0755 services/sulla-agent/media/segment.py /opt/sulla-media/bin/sulla-segment

RUN ln -s /usr/bin/ffmpeg /opt/sulla-media/bin/ffmpeg \
 && ln -s /usr/bin/ffprobe /opt/sulla-media/bin/ffprobe \
 && python3 -m venv /opt/sulla-media/venv \
 && /opt/sulla-media/venv/bin/pip install --disable-pip-version-check --no-cache-dir \
      --require-hashes -r /tmp/sulla-media-requirements.lock \
 && rm /tmp/sulla-media-requirements.lock \
 && cat > /opt/sulla-media/VERSION.json <<EOF
{
  "components": {
    "ffmpeg": {"version": "$(dpkg-query -W -f='${Version}' ffmpeg)", "sha256": "$(sha256sum /usr/bin/ffmpeg | cut -d' ' -f1)"},
    "ffprobe": {"version": "$(dpkg-query -W -f='${Version}' ffmpeg)", "sha256": "$(sha256sum /usr/bin/ffprobe | cut -d' ' -f1)"},
    "whisper.cpp": {"version": "v1.8.4", "sha256": "$(sha256sum /opt/sulla-media/bin/whisper-cli | cut -d' ' -f1)"},
    "whisper-base.en": {"version": "5359861c739e955e79d9a303bcbc70fb988958b1", "sha256": "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002"},
    "rnnoise": {"version": "GregorR/rnnoise-models@3eee541a283fd3b8f81b85b1748e3b9ccbefa04d", "sha256": "70bb6685eb0c2a1d18e2918dca3fbfbd39317010b1802eb1b6ea73a92f3fdec0"},
    "selfie-multiclass": {"version": "MediaPipe float32/1", "sha256": "c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0"},
    "sulla-segment": {"version": "1.0.0", "sha256": "$(sha256sum /opt/sulla-media/bin/sulla-segment | cut -d' ' -f1)"},
    "python3": {"version": "$(python3 --version | cut -d' ' -f2)", "sha256": "$(sha256sum "$(readlink -f "$(command -v python3)")" | cut -d' ' -f1)"},
    "ai-edge-litert": {"version": "$(/opt/sulla-media/venv/bin/python -c 'from importlib.metadata import version; print(version("ai-edge-litert"))')", "sha256": "$(sha256sum "$(find /opt/sulla-media/venv/lib -path '*/ai_edge_litert-*.dist-info/RECORD' -print -quit)" | cut -d' ' -f1)"},
    "numpy": {"version": "$(/opt/sulla-media/venv/bin/python -c 'from importlib.metadata import version; print(version("numpy"))')", "sha256": "$(sha256sum "$(find /opt/sulla-media/venv/lib -path '*/numpy-*.dist-info/RECORD' -print -quit)" | cut -d' ' -f1)"},
    "Pillow": {"version": "$(/opt/sulla-media/venv/bin/python -c 'from importlib.metadata import version; print(version("Pillow"))')", "sha256": "$(sha256sum "$(find /opt/sulla-media/venv/lib -path '*/pillow-*.dist-info/RECORD' -print -quit)" | cut -d' ' -f1)"},
    "font-dejavu-core": {"version": "$(dpkg-query -W -f='${Version}' fonts-dejavu-core)", "sha256": "$(sha256sum /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf | cut -d' ' -f1)"}
  },
  "fontPath": "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
}
EOF

RUN useradd --create-home --uid 10001 --shell /bin/bash sulla \
 && install -d -o sulla -g sulla /workspace /home/sulla/.codex /home/sulla/.claude /usr/local/libexec \
      /run/secrets/sulla-agent /run/sulla-bootstrap /run/sulla-control /run/sulla-control/inbox \
 && chmod 0700 /run/secrets/sulla-agent /run/sulla-bootstrap /run/sulla-control /run/sulla-control/inbox

# Legacy Files consumers continue using this path while the mount itself is
# propagated through the stable parent bind at /mnt/sulla.
RUN install -d -m 0755 /mnt/sulla && ln -s /mnt/sulla/files /mnt/sulla-files

COPY --chmod=0755 resources/darwin/bin/sulla /usr/local/libexec/sulla-remote
COPY --chmod=0755 services/sulla-agent/secret-env.sh /usr/local/libexec/sulla-secret-env.sh
COPY --chmod=0755 services/sulla-agent/yarn-cache-wrapper.sh /usr/local/libexec/sulla-yarn-cache-wrapper.sh
COPY --chmod=0755 services/sulla-agent/yarn-cache-sweep.sh /usr/local/libexec/sulla-yarn-cache-sweep
COPY --chmod=0755 services/sulla-agent/sulla-wrapper.sh /usr/local/bin/sulla
COPY --chmod=0755 services/sulla-agent/entrypoint.sh /usr/local/bin/sulla-agent-entrypoint
COPY --chown=sulla:sulla services/sulla-agent/supervisor.mjs /usr/local/libexec/sulla-agent-supervisor.mjs
COPY --chown=sulla:sulla services/sulla-agent/codex-home-policy.mjs /usr/local/libexec/codex-home-policy.mjs

ENV HOME=/home/sulla \
    CODEX_HOME=/home/sulla/.codex \
    PATH=/opt/sulla-media/bin:/opt/sulla-media/venv/bin:${PATH} \
    SULLA_HOST=host.docker.internal

RUN ln -s "$(readlink -f /usr/local/bin/corepack)" /usr/local/libexec/sulla-corepack \
 && ln -sf /usr/local/libexec/sulla-yarn-cache-wrapper.sh /usr/local/bin/yarn \
 && ln -sf /usr/local/libexec/sulla-yarn-cache-wrapper.sh /usr/local/bin/yarnpkg \
 && ln -sf /usr/local/libexec/sulla-yarn-cache-wrapper.sh /usr/local/bin/corepack
WORKDIR /workspace
USER sulla

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sulla-agent-entrypoint"]
