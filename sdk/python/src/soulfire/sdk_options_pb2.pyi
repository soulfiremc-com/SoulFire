from google.protobuf import descriptor_pb2 as _descriptor_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor
SDK_METHOD_FIELD_NUMBER: _ClassVar[int]
sdk_method: _descriptor.FieldDescriptor
SDK_TASK_FIELD_NUMBER: _ClassVar[int]
sdk_task: _descriptor.FieldDescriptor
SDK_PARAM_FIELD_NUMBER: _ClassVar[int]
sdk_param: _descriptor.FieldDescriptor

class SdkTaskOptions(_message.Message):
    __slots__ = ("method", "result", "doc", "extra_params", "ts_options", "omit", "fixed", "validator")
    METHOD_FIELD_NUMBER: _ClassVar[int]
    RESULT_FIELD_NUMBER: _ClassVar[int]
    DOC_FIELD_NUMBER: _ClassVar[int]
    EXTRA_PARAMS_FIELD_NUMBER: _ClassVar[int]
    TS_OPTIONS_FIELD_NUMBER: _ClassVar[int]
    OMIT_FIELD_NUMBER: _ClassVar[int]
    FIXED_FIELD_NUMBER: _ClassVar[int]
    VALIDATOR_FIELD_NUMBER: _ClassVar[int]
    method: str
    result: str
    doc: str
    extra_params: _containers.RepeatedCompositeFieldContainer[SdkParamOptions]
    ts_options: str
    omit: _containers.RepeatedScalarFieldContainer[str]
    fixed: _containers.RepeatedCompositeFieldContainer[SdkFixedValue]
    validator: str
    def __init__(self, method: _Optional[str] = ..., result: _Optional[str] = ..., doc: _Optional[str] = ..., extra_params: _Optional[_Iterable[_Union[SdkParamOptions, _Mapping]]] = ..., ts_options: _Optional[str] = ..., omit: _Optional[_Iterable[str]] = ..., fixed: _Optional[_Iterable[_Union[SdkFixedValue, _Mapping]]] = ..., validator: _Optional[str] = ...) -> None: ...

class SdkFixedValue(_message.Message):
    __slots__ = ("field", "value")
    FIELD_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    field: str
    value: SdkValue
    def __init__(self, field: _Optional[str] = ..., value: _Optional[_Union[SdkValue, _Mapping]] = ...) -> None: ...

class SdkValue(_message.Message):
    __slots__ = ("bool_value", "int_value", "double_value", "string_value")
    BOOL_VALUE_FIELD_NUMBER: _ClassVar[int]
    INT_VALUE_FIELD_NUMBER: _ClassVar[int]
    DOUBLE_VALUE_FIELD_NUMBER: _ClassVar[int]
    STRING_VALUE_FIELD_NUMBER: _ClassVar[int]
    bool_value: bool
    int_value: int
    double_value: float
    string_value: str
    def __init__(self, bool_value: bool = ..., int_value: _Optional[int] = ..., double_value: _Optional[float] = ..., string_value: _Optional[str] = ...) -> None: ...

class SdkParamOptions(_message.Message):
    __slots__ = ("name", "ts_name", "py_name", "ts_positional", "py_positional", "default_value", "run_default_value", "min", "min_exclusive", "max", "doc", "adapter", "adapter_args", "ts_type", "py_type", "max_exclusive", "min_param", "max_param", "min_length", "max_length", "optional", "required", "ts_skip", "py_skip", "kt_type")
    NAME_FIELD_NUMBER: _ClassVar[int]
    TS_NAME_FIELD_NUMBER: _ClassVar[int]
    PY_NAME_FIELD_NUMBER: _ClassVar[int]
    TS_POSITIONAL_FIELD_NUMBER: _ClassVar[int]
    PY_POSITIONAL_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_VALUE_FIELD_NUMBER: _ClassVar[int]
    RUN_DEFAULT_VALUE_FIELD_NUMBER: _ClassVar[int]
    MIN_FIELD_NUMBER: _ClassVar[int]
    MIN_EXCLUSIVE_FIELD_NUMBER: _ClassVar[int]
    MAX_FIELD_NUMBER: _ClassVar[int]
    DOC_FIELD_NUMBER: _ClassVar[int]
    ADAPTER_FIELD_NUMBER: _ClassVar[int]
    ADAPTER_ARGS_FIELD_NUMBER: _ClassVar[int]
    TS_TYPE_FIELD_NUMBER: _ClassVar[int]
    PY_TYPE_FIELD_NUMBER: _ClassVar[int]
    MAX_EXCLUSIVE_FIELD_NUMBER: _ClassVar[int]
    MIN_PARAM_FIELD_NUMBER: _ClassVar[int]
    MAX_PARAM_FIELD_NUMBER: _ClassVar[int]
    MIN_LENGTH_FIELD_NUMBER: _ClassVar[int]
    MAX_LENGTH_FIELD_NUMBER: _ClassVar[int]
    OPTIONAL_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_FIELD_NUMBER: _ClassVar[int]
    TS_SKIP_FIELD_NUMBER: _ClassVar[int]
    PY_SKIP_FIELD_NUMBER: _ClassVar[int]
    KT_TYPE_FIELD_NUMBER: _ClassVar[int]
    name: str
    ts_name: str
    py_name: str
    ts_positional: bool
    py_positional: bool
    default_value: SdkValue
    run_default_value: SdkValue
    min: float
    min_exclusive: bool
    max: float
    doc: str
    adapter: str
    adapter_args: _containers.RepeatedScalarFieldContainer[str]
    ts_type: str
    py_type: str
    max_exclusive: bool
    min_param: str
    max_param: str
    min_length: int
    max_length: int
    optional: bool
    required: bool
    ts_skip: bool
    py_skip: bool
    kt_type: str
    def __init__(self, name: _Optional[str] = ..., ts_name: _Optional[str] = ..., py_name: _Optional[str] = ..., ts_positional: bool = ..., py_positional: bool = ..., default_value: _Optional[_Union[SdkValue, _Mapping]] = ..., run_default_value: _Optional[_Union[SdkValue, _Mapping]] = ..., min: _Optional[float] = ..., min_exclusive: bool = ..., max: _Optional[float] = ..., doc: _Optional[str] = ..., adapter: _Optional[str] = ..., adapter_args: _Optional[_Iterable[str]] = ..., ts_type: _Optional[str] = ..., py_type: _Optional[str] = ..., max_exclusive: bool = ..., min_param: _Optional[str] = ..., max_param: _Optional[str] = ..., min_length: _Optional[int] = ..., max_length: _Optional[int] = ..., optional: bool = ..., required: bool = ..., ts_skip: bool = ..., py_skip: bool = ..., kt_type: _Optional[str] = ...) -> None: ...

class SdkMethodOptions(_message.Message):
    __slots__ = ("target", "ts_name", "py_name", "doc", "scope", "fixed", "params", "ts_request_object", "py_request_object", "request_optional", "returns_field", "returns_void", "check", "check_field", "returns_check", "control", "check_message", "ts_skip", "py_skip")
    TARGET_FIELD_NUMBER: _ClassVar[int]
    TS_NAME_FIELD_NUMBER: _ClassVar[int]
    PY_NAME_FIELD_NUMBER: _ClassVar[int]
    DOC_FIELD_NUMBER: _ClassVar[int]
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    FIXED_FIELD_NUMBER: _ClassVar[int]
    PARAMS_FIELD_NUMBER: _ClassVar[int]
    TS_REQUEST_OBJECT_FIELD_NUMBER: _ClassVar[int]
    PY_REQUEST_OBJECT_FIELD_NUMBER: _ClassVar[int]
    REQUEST_OPTIONAL_FIELD_NUMBER: _ClassVar[int]
    RETURNS_FIELD_FIELD_NUMBER: _ClassVar[int]
    RETURNS_VOID_FIELD_NUMBER: _ClassVar[int]
    CHECK_FIELD_NUMBER: _ClassVar[int]
    CHECK_FIELD_FIELD_NUMBER: _ClassVar[int]
    RETURNS_CHECK_FIELD_NUMBER: _ClassVar[int]
    CONTROL_FIELD_NUMBER: _ClassVar[int]
    CHECK_MESSAGE_FIELD_NUMBER: _ClassVar[int]
    TS_SKIP_FIELD_NUMBER: _ClassVar[int]
    PY_SKIP_FIELD_NUMBER: _ClassVar[int]
    target: str
    ts_name: str
    py_name: str
    doc: str
    scope: _containers.RepeatedCompositeFieldContainer[SdkScopeField]
    fixed: _containers.RepeatedCompositeFieldContainer[SdkFixedValue]
    params: _containers.RepeatedCompositeFieldContainer[SdkParamOptions]
    ts_request_object: bool
    py_request_object: bool
    request_optional: bool
    returns_field: str
    returns_void: bool
    check: str
    check_field: str
    returns_check: bool
    control: bool
    check_message: str
    ts_skip: bool
    py_skip: bool
    def __init__(self, target: _Optional[str] = ..., ts_name: _Optional[str] = ..., py_name: _Optional[str] = ..., doc: _Optional[str] = ..., scope: _Optional[_Iterable[_Union[SdkScopeField, _Mapping]]] = ..., fixed: _Optional[_Iterable[_Union[SdkFixedValue, _Mapping]]] = ..., params: _Optional[_Iterable[_Union[SdkParamOptions, _Mapping]]] = ..., ts_request_object: bool = ..., py_request_object: bool = ..., request_optional: bool = ..., returns_field: _Optional[str] = ..., returns_void: bool = ..., check: _Optional[str] = ..., check_field: _Optional[str] = ..., returns_check: bool = ..., control: bool = ..., check_message: _Optional[str] = ..., ts_skip: bool = ..., py_skip: bool = ...) -> None: ...

class SdkScopeField(_message.Message):
    __slots__ = ("field", "source")
    FIELD_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    field: str
    source: str
    def __init__(self, field: _Optional[str] = ..., source: _Optional[str] = ...) -> None: ...
