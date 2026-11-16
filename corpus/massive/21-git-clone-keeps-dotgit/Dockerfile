FROM python:3.12-slim
RUN apt-get update && apt-get install -y git
RUN git clone https://github.com/pallets/click.git /app
WORKDIR /app
RUN pip install .
CMD ["python", "-c", "import click; print(click.__version__)"]
