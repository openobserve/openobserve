// Copyright 2026 OpenObserve Inc.

// Non-core mono logos split into a single lazy chunk loaded on first render.

import ApacheKafka from "~icons/mdi/apache-kafka";
import Kubernetes from "~icons/mdi/kubernetes";
import Terraform from "~icons/mdi/terraform";
import Ansible from "~icons/mdi/ansible";
import Linux from "~icons/mdi/linux";
import Aws from "~icons/mdi/aws";
import MicrosoftAzure from "~icons/mdi/microsoft-azure";
import GoogleCloud from "~icons/mdi/google-cloud";
import LanguageJava from "~icons/mdi/language-java";
import LanguagePython from "~icons/mdi/language-python";
import LanguageRust from "~icons/mdi/language-rust";
import LanguageGo from "~icons/mdi/language-go";
import NodeJs from "~icons/mdi/nodejs";
import DotNet from "~icons/mdi/dot-net";
import LanguageTypescript from "~icons/mdi/language-typescript";
import ReactLogo from "~icons/mdi/react";
import VueJs from "~icons/mdi/vuejs";
import GraphQl from "~icons/mdi/graphql";
import GitHub from "~icons/mdi/github";
import GitLab from "~icons/mdi/gitlab";
import Jira from "~icons/mdi/jira";
import Slack from "~icons/mdi/slack";
import Apple from "~icons/mdi/apple";
import MicrosoftWindows from "~icons/mdi/microsoft-windows";
import MicrosoftOffice from "~icons/mdi/microsoft-office";
import Google from "~icons/mdi/google";

export const lazyMonoLogos = {
  ApacheKafka,
  Kubernetes,
  Terraform,
  Ansible,
  Linux,
  Aws,
  MicrosoftAzure,
  GoogleCloud,
  LanguageJava,
  LanguagePython,
  LanguageRust,
  LanguageGo,
  NodeJs,
  DotNet,
  LanguageTypescript,
  ReactLogo,
  VueJs,
  GraphQl,
  GitHub,
  GitLab,
  Jira,
  Slack,
  Apple,
  MicrosoftWindows,
  MicrosoftOffice,
  Google,
} as const;

export type LazyMonoLogoKey = keyof typeof lazyMonoLogos;
