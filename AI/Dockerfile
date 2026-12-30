FROM golang:1.24-alpine AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /corex-ai .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates
COPY --from=build /corex-ai /corex-ai
EXPOSE 8080
CMD ["/corex-ai"]
