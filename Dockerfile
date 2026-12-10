# Python as in .python-version, uv as on the dev machine, dependencies from uv.lock (tzdata: Europe/Warsaw, risk 17).
FROM python:3.13.7-slim-trixie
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
