# for deploy.sh, and for whoever looks after it

output "url" {
  value = "https://${var.domain_name}"
}

output "distribution_id" {
  value = aws_cloudfront_distribution.main.id
}

output "cluster" {
  value = aws_ecs_cluster.main.name
}

output "service" {
  value = aws_ecs_service.main.name
}

output "table" {
  value = aws_dynamodb_table.main.name
}

output "saves_bucket" {
  value = aws_s3_bucket.saves.id
}
