FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
COPY Hello.java .
RUN javac -d out Hello.java && jar --create --file app.jar --main-class Hello -C out .

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /src/app.jar .
USER 1000
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
