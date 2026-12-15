import { create, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import { anyUnpack, AnySchema, type Any } from "@bufbuild/protobuf/wkt";
import { expect } from "bun:test";

/** Returns the packed input of a captured task request. The test fails when it is missing. */
export function taskInput(request: { readonly input?: Any | undefined } | undefined): Any {
  const input = request?.input;
  expect(input).toBeDefined();
  return input ?? create(AnySchema);
}

/** Unpacks the task input of `request` as `schema`. The test fails when it does not match. */
export function unpackTaskInput<Desc extends DescMessage>(
  request: { readonly input?: Any | undefined } | undefined,
  schema: Desc,
): MessageShape<Desc> {
  const message = anyUnpack(taskInput(request), schema);
  expect(message).toBeDefined();
  return message ?? create(schema);
}
