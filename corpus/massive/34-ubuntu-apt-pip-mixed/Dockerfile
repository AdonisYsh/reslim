FROM ubuntu:24.04
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y python3 python3-pip python3-dev build-essential
RUN pip3 install --break-system-packages numpy pandas
COPY main.py /main.py
CMD ["python3", "/main.py"]
