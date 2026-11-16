FROM postgres:16-alpine
LABEL maintainer="ops@example.com" org.opencontainers.image.source="https://example.com/db"
ENV POSTGRES_DB=app \
    POSTGRES_USER=app
EXPOSE 5432
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD pg_isready -U app -d app || exit 1
