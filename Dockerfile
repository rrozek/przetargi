# Python as in .python-version, uv as on the dev machine, dependencies from uv.lock (tzdata: Europe/Warsaw, risk 17).
FROM python:3.13.7-slim-trixie AS app
COPY --from=ghcr.io/astral-sh/uv:0.12.2 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
ENV UV_PYTHON_DOWNLOADS=never UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
WORKDIR /app
COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project
COPY src ./src
COPY profile.example.toml ./
RUN uv sync --frozen --no-dev
ENV PATH=/app/.venv/bin:$PATH
CMD ["przetargi", "--help"]

# `docker compose run --rm convert` (ADR 0002 § 2.5): the app plus the document converters, in a container without
# network, secrets or the database. RAR needs the unRAR codec, which Debian ships only in non-free (7zip-rar, for
# /usr/lib/7zip/7z; the standalone 7zz has no RAR)
FROM app AS convert
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
        libreoffice-writer-nogui libreoffice-calc-nogui poppler-utils 7zip 7zip-rar \
    && rm -rf /var/lib/apt/lists/*

# the default target stays the app image (`docker compose build`, `docker build .`)
FROM app
