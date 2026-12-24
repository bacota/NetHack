# The game server.  The Lambda starts it by setting the desired count of the
# service to 1, and it sets that to 0 itself when nobody plays.

data "aws_ecr_repository" "server" {
  name = "nethack-multihero" # ../shared
}

data "aws_iam_policy_document" "task_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

# --- what ECS needs to start the container

data "aws_iam_policy_document" "execution" {
  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [data.aws_ecr_repository.server.arn]
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.server.arn}:*"]
  }
}

resource "aws_iam_role" "execution" {
  name               = "${local.name}-execution"
  assume_role_policy = data.aws_iam_policy_document.task_assume.json
}

resource "aws_iam_role_policy" "execution" {
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

# --- what the server itself may do

data "aws_iam_policy_document" "server" {
  statement {
    actions = [
      "dynamodb:ConditionCheckItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem",
    ]
    resources = [aws_dynamodb_table.main.arn]
  }
  statement {
    actions   = ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.saves.arn}/*"]
  }
  statement {
    # without it, S3 says "forbidden" instead of "not found"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.saves.arn]
  }
  statement {
    actions   = ["ecs:UpdateService"]
    resources = [aws_ecs_service.main.arn]
  }
  statement {
    actions   = ["route53:ChangeResourceRecordSets"]
    resources = [data.aws_route53_zone.main.arn]
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
      values   = [local.origin_name]
    }
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "route53:ChangeResourceRecordSetsRecordTypes"
      values   = ["A"]
    }
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "route53:ChangeResourceRecordSetsActions"
      values   = ["UPSERT"]
    }
  }
  statement {
    actions   = ["route53:GetChange"]
    resources = ["arn:aws:route53:::change/*"]
  }
  statement {
    # can't be limited to a resource
    actions   = ["ec2:DescribeNetworkInterfaces"]
    resources = ["*"]
  }
}

resource "aws_iam_role" "server" {
  name               = "${local.name}-server"
  assume_role_policy = data.aws_iam_policy_document.task_assume.json
}

resource "aws_iam_role_policy" "server" {
  role   = aws_iam_role.server.id
  policy = data.aws_iam_policy_document.server.json
}

# ---

resource "aws_cloudwatch_log_group" "server" {
  name              = "/ecs/${local.name}"
  retention_in_days = var.log_retention_days
}

resource "aws_ecs_cluster" "main" {
  name = local.name
}

resource "aws_ecs_task_definition" "server" {
  family                   = local.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.server.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64" # saved games can't move to another one
  }
  container_definitions = jsonencode([{
    name         = "server"
    image        = "${data.aws_ecr_repository.server.repository_url}:${var.image_tag}"
    essential    = true
    portMappings = [{ containerPort = local.server_port }]
    stopTimeout  = 120 # to save and upload all games
    linuxParameters = {
      initProcessEnabled = true # collects engines whose server has died
    }
    healthCheck = {
      command     = ["CMD", "container/health.sh"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 300 # it may have to wait for the lease of the last one
    }
    environment = [for name, value in {
      AWS_REGION           = var.aws_region
      TABLE_NAME           = aws_dynamodb_table.main.name
      SAVES_BUCKET         = aws_s3_bucket.saves.id
      CLUSTER              = local.name
      SERVICE              = local.name
      SLOT                 = "1"
      ZONE_ID              = var.route53_zone_id
      ORIGIN_NAME          = local.origin_name
      DOMAIN_NAME          = var.domain_name
      PORT                 = tostring(local.server_port)
      IDLE_MINUTES         = tostring(var.idle_minutes)
      IDLE_WARNING_MINUTES = tostring(var.idle_warning_minutes)
      LINGER_MINUTES       = tostring(var.container_linger_minutes)
      MAX_RUNNING_GAMES    = tostring(var.max_running_games)
      MAX_ENGINE_MB        = "256"
    } : { name = name, value = value }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.server.name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "server"
      }
    }
  }])
}

resource "aws_ecs_service" "main" {
  name            = local.name
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.server.arn
  launch_type     = "FARGATE"
  desired_count   = 0
  # never two at once: the old one stops first
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = 0
  availability_zone_rebalancing      = "DISABLED"
  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.server.id]
    assign_public_ip = true
  }
  lifecycle {
    ignore_changes = [desired_count] # the Lambda's and the server's
  }
}
