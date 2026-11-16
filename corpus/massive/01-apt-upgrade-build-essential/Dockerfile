FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get upgrade -y && apt-get install -y build-essential python3 git
COPY app.py /app/app.py
WORKDIR /app
CMD ["python3", "app.py"]
