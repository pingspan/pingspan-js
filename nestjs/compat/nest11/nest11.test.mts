// The module's tests (test/cases.ts and test/webhook-cases.ts) on Nest 11. @pingspan/nestjs is injected, a copy rather
// than a link, so it resolves its peer @nestjs/common to this package's Nest 11. The file is
// not type-checked here: the cases are, against Nest 12's declarations.
import "reflect-metadata";
import { Controller, Module, Post } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import * as pkg from "@pingspan/nestjs";
import { moduleTests } from "../../test/cases.ts";
import { webhookTests } from "../../test/webhook-cases.ts";

moduleTests({ Module, Test, PingSpanModule: pkg.PingSpanModule });
webhookTests({ Module, Controller, Post, NestFactory, FastifyAdapter, pkg });
