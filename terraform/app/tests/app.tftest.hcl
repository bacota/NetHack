# Without AWS: the provider only pretends.  multihero/test/terraform.test.mjs
# runs this for both sample files of variables:
#
#   terraform init -backend=false
#   terraform test -var-file=../environments/dev.tfvars.example

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_route53_zone" {
    defaults = { name = "example.com", zone_id = "ZEXAMPLE", arn = "arn:aws:route53:::hostedzone/ZEXAMPLE" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] }
  }
  mock_data "aws_ecr_repository" {
    defaults = { repository_url = "000000000000.dkr.ecr.us-east-1.amazonaws.com/nethack-multihero" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/any" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:us-east-1:000000000000:function:any", invoke_arn = "arn:aws:apigateway:us-east-1:lambda:path/any" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:000000000000:task-definition/any:1" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { id = "arn:aws:ecs:us-east-1:000000000000:cluster/any" }
  }
  mock_resource "aws_apigatewayv2_api" {
    defaults = { api_endpoint = "https://abc.execute-api.us-east-1.amazonaws.com", execution_arn = "arn:aws:execute-api:us-east-1:000000000000:abc" }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { arn = "arn:aws:cloudfront::000000000000:distribution/E1" }
  }
}

variables {
  image_tag = "abc"
}

run "sample" {
  assert {
    condition     = aws_ecs_service.main.desired_count == 0 && aws_ecs_service.main.deployment_maximum_percent == 100
    error_message = "Terraform must not start the container, nor two at once."
  }
  assert {
    condition     = aws_dynamodb_table.main.deletion_protection_enabled == !var.can_destroy_data && aws_s3_bucket.saves.force_destroy == var.can_destroy_data
    error_message = "can_destroy_data must decide about the table and the bucket."
  }
  assert {
    condition = (aws_s3_bucket.saves.bucket == "nethack-${var.environment}-saves-000000000000"
    && aws_s3_bucket.page.bucket == "nethack-${var.environment}-page-000000000000")
    error_message = "The buckets must have the names in README.md."
  }
  assert {
    condition     = (var.environment == "prod") == var.is_caching_enabled && (var.environment == "prod") == !var.can_destroy_data
    error_message = "The sample files aren't as they should be."
  }
  assert {
    condition = jsondecode(aws_ecs_task_definition.server.container_definitions)[0].image == (
    "000000000000.dkr.ecr.us-east-1.amazonaws.com/nethack-multihero:abc")
    error_message = "Wrong image."
  }
  assert {
    condition     = contains(keys(aws_s3_object.page), "index.html") && !contains(keys(aws_s3_object.page), "")
    error_message = "The page is missing."
  }
  assert {
    condition     = one([for o in aws_cloudfront_distribution.main.origin : o.domain_name if o.origin_id == "server"]) == aws_route53_record.origin.name
    error_message = "CloudFront must look for the server where it writes its address."
  }
  assert {
    condition     = one([for o in aws_cloudfront_distribution.main.origin : o.domain_name if o.origin_id == "api"]) == "abc.execute-api.us-east-1.amazonaws.com"
    error_message = "Wrong address of the API."
  }
  assert {
    condition     = alltrue([for b in aws_cloudfront_distribution.main.ordered_cache_behavior : b.cache_policy_id == local.cache_policies.disabled])
    error_message = "Only the page may be cached."
  }
}

run "with_caching" {
  variables {
    is_caching_enabled = true
  }
  assert {
    condition     = aws_cloudfront_distribution.main.default_cache_behavior[0].cache_policy_id == local.cache_policies.optimized
    error_message = "CloudFront should cache the page."
  }
  assert {
    condition     = alltrue([for o in aws_s3_object.page : o.cache_control == "max-age=0, s-maxage=86400"])
    error_message = "Browsers must always ask."
  }
}

run "without_caching" {
  variables {
    is_caching_enabled = false
  }
  assert {
    condition     = aws_cloudfront_distribution.main.default_cache_behavior[0].cache_policy_id == local.cache_policies.disabled
    error_message = "CloudFront shouldn't cache the page."
  }
  assert {
    condition     = alltrue([for o in aws_s3_object.page : o.cache_control == "no-cache"])
    error_message = "Browsers must always ask."
  }
}

run "certificate_from_another_region" {
  command = plan
  variables {
    certificate_arn = "arn:aws:acm:eu-central-1:000000000000:certificate/example"
  }
  expect_failures = [var.certificate_arn]
}

run "warning_after_the_end" {
  command = plan
  variables {
    idle_minutes         = 5
    idle_warning_minutes = 5
  }
  expect_failures = [var.idle_warning_minutes]
}

run "domain_of_somebody_else" {
  command = plan
  variables {
    domain_name = "play.notexample.com"
  }
  expect_failures = [data.aws_route53_zone.main]
}
