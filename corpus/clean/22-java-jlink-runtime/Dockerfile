FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
COPY Hello.java .
RUN javac -d out Hello.java \
 && jar --create --file app.jar --main-class Hello -C out . \
 && jlink --add-modules java.base --strip-debug --no-man-pages --no-header-files \
          --compress=zip-6 --output /javaruntime

FROM debian:bookworm-slim
ENV PATH="/opt/java/bin:${PATH}"
COPY --from=build /javaruntime /opt/java
COPY --from=build /src/app.jar /app/app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
