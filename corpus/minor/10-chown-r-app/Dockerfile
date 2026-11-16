FROM python:3.12-slim
RUN useradd --system --create-home app
WORKDIR /app
COPY app/ /app/
RUN chown -R app:app /app
USER app
CMD ["python", "app.py"]
