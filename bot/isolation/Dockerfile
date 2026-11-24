ARG NODE_IMAGE
FROM ${NODE_IMAGE} AS base
RUN mkdir -p /opt/isolation /workspace /state /run/provider /run/pi-rpc /run/provider-secrets \
    && chown node:node /workspace /state /run/provider /run/pi-rpc /run/provider-secrets
COPY policy.mjs /opt/isolation/
USER 1000:1000

FROM base AS provider
COPY provider.mjs /opt/isolation/provider.mjs
CMD ["node", "/opt/isolation/provider.mjs"]

FROM base AS runtime
USER 0
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl file perl unzip \
       python3 python3-venv pandoc weasyprint libreoffice-impress poppler-utils \
       fonts-dejavu-core fonts-liberation fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/skill-venv \
    && /opt/skill-venv/bin/pip --disable-pip-version-check install python-pptx==1.0.2 PyMuPDF==1.26.3
COPY --chown=1000:1000 pi-runtime/ /opt/pi-runtime/
COPY --chown=1000:1000 pi-config/ /opt/pi-config/
COPY --chown=1000:1000 skills/extract-text/ /opt/skills/extract-text/
COPY --chown=1000:1000 skills/write-html/ /opt/skills/write-html/
COPY --chown=1000:1000 skills/md2pdf/ /opt/skills/md2pdf/
COPY --chown=1000:1000 skills/powerpoint/ /opt/skills/powerpoint/
COPY --chown=1000:1000 bot-skills/rocket-room/ /opt/skills/rocket-room/
COPY runtime.mjs guards.mjs content-safety.mjs room-relay.mjs attachment-cache.mjs /opt/isolation/
USER 1000:1000
WORKDIR /workspace
CMD ["node", "/opt/isolation/runtime.mjs"]
