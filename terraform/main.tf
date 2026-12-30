# A tiny stack that runs with no cloud account: it writes one release note to disk
# with the free built-in `local` provider. The pipeline around it (format, validate,
# lint, policy scan, plan comment, approved apply) is the point, not the resource.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    local = {
      source  = "hashicorp/local"
      version = "~> 2.5"
    }
  }
}

variable "environment" {
  type        = string
  description = "Which environment the release note is for."
  default     = "staging"

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production."
  }
}

variable "release" {
  type        = string
  description = "The release label written into the note."
  default     = "1.0.0"
}

resource "local_file" "release_note" {
  filename        = "${path.module}/out/${var.environment}-release.txt"
  content         = "Release ${var.release} for ${var.environment} (mock deploy, no cloud account).\n"
  file_permission = "0644"
}

output "release_file" {
  description = "Path of the release note the apply wrote."
  value       = local_file.release_note.filename
}
