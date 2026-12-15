import "reflect-metadata";
import { Controller, Module, Post } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import * as pkg from "../dist/esm/index.js";
import { moduleTests } from "./cases.ts";
import { webhookTests } from "./webhook-cases.ts";

moduleTests({ Module, Test, PingSpanModule: pkg.PingSpanModule });
webhookTests({ Module, Controller, Post, NestFactory, FastifyAdapter, pkg });
