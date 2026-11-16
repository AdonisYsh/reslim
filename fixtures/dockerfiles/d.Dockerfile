# Fixture d: Python app, single stage.
# Deliberate problem: pip install without --no-cache-dir leaves downloaded
# wheels in /root/.cache/pip.
FROM python:3.13.15-slim-trixie

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY . .

EXPOSE 8000
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
