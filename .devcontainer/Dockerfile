FROM mcr.microsoft.com/devcontainers/javascript-node:5-24-trixie

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates wget xvfb xauth x11vnc novnc websockify fluxbox sqlite3 tesseract-ocr poppler-utils \
    && wget -q -O /tmp/obsidian.deb https://github.com/obsidianmd/obsidian-releases/releases/download/v1.15.1/obsidian_1.15.1_amd64.deb \
    && echo "f77b6dfc8c040214f2febad2b1b9b051b6a838a47b0f4fb90a31cfcb79b8fcec  /tmp/obsidian.deb" | sha256sum -c - \
    && apt-get install -y /tmp/obsidian.deb \
    && rm /tmp/obsidian.deb \
    && rm -rf /var/lib/apt/lists/*

RUN apt-get update \
    && apt-get install -y --no-install-recommends libasound2t64 \
    && rm -rf /var/lib/apt/lists/*
