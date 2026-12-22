#pragma once

#include <napi.h>

Napi::Value DetectCpuTopology(const Napi::CallbackInfo& info);
Napi::Value CreateProcessJob(const Napi::CallbackInfo& info);
Napi::Value AssignProcessToJob(const Napi::CallbackInfo& info);
Napi::Value IsProcessInJobJs(const Napi::CallbackInfo& info);
Napi::Value TerminateProcessJob(const Napi::CallbackInfo& info);
Napi::Value ReleaseProcessJob(const Napi::CallbackInfo& info);
Napi::Value CloseProcessJob(const Napi::CallbackInfo& info);
Napi::Value ListProcessJobPids(const Napi::CallbackInfo& info);
Napi::Value GetProcessAffinityMaskJs(const Napi::CallbackInfo& info);
Napi::Value SetProcessAffinityMaskJs(const Napi::CallbackInfo& info);
