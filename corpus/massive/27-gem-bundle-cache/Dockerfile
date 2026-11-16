FROM ruby:3.3-slim
RUN apt-get update && apt-get install -y build-essential
WORKDIR /app
COPY Gemfile ./
RUN bundle install
COPY app.rb .
CMD ["ruby", "app.rb"]
