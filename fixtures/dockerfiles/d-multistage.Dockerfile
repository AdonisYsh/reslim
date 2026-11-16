# Fixture d-multistage: the same app as d, built in two stages.
# pip still runs without --no-cache-dir, but its cache stays in the build
# stage; only the virtualenv is copied into the final image.
FROM python:3.13.15-slim-trixie AS build

RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

FROM python:3.13.15-slim-trixie

COPY --from=build /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

WORKDIR /app
COPY . .

EXPOSE 8000
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
