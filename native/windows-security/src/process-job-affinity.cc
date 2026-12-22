#include "process-job-affinity.h"

#include <windows.h>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

namespace {

constexpr uint32_t kJobHandleMagic = 0x4F52434A;  // 'ORCJ'

struct ProcessJobBox {
  uint32_t magic = kJobHandleMagic;
  HANDLE handle = nullptr;
  DWORD baseFlags = 0;
  DWORD activeProcessLimit = 0;
  bool hasPendingAffinity = false;
  ULONG_PTR pendingAffinityMask = 0;
};

void FinalizeProcessJobBox(Napi::Env /*env*/, ProcessJobBox* box) {
  if (box != nullptr) {
    if (box->handle != nullptr) {
      CloseHandle(box->handle);
      box->handle = nullptr;
    }
    box->magic = 0;
    delete box;
  }
}

ProcessJobBox* UnwrapJobBox(const Napi::Value& value) {
  Napi::Value candidate = value;
  if (candidate.IsObject() && !candidate.IsExternal()) {
    auto obj = candidate.As<Napi::Object>();
    if (obj.Has("handle")) {
      candidate = obj.Get("handle");
    }
  }
  if (!candidate.IsExternal()) {
    return nullptr;
  }
  auto* box = candidate.As<Napi::External<ProcessJobBox>>().Data();
  if (box == nullptr || box->magic != kJobHandleMagic) {
    return nullptr;
  }
  return box;
}

std::string FormatMaskHex(ULONG_PTR mask) {
  char buffer[32];
  std::snprintf(buffer, sizeof(buffer), "0x%llx", static_cast<unsigned long long>(mask));
  return std::string(buffer);
}

uint32_t PopcountMask(ULONG_PTR mask) {
  uint64_t value = static_cast<uint64_t>(mask);
  uint32_t count = 0;
  while (value != 0) {
    value &= (value - 1);
    ++count;
  }
  return count;
}

bool ParseAffinityMask(const Napi::Value& value, ULONG_PTR* outMask) {
  if (outMask == nullptr || value.IsNull() || value.IsUndefined()) {
    return false;
  }
  uint64_t parsed = 0;
  if (value.IsString()) {
    std::string text = value.As<Napi::String>().Utf8Value();
    if (text.empty()) {
      return false;
    }
    int base = 10;
    size_t start = 0;
    if (text.size() > 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X')) {
      base = 16;
      start = 2;
    }
    if (start >= text.size()) {
      return false;
    }
    // Reject leading whitespace, signs ('-' wraps to ULLONG_MAX in strtoull), and non-digits.
    for (size_t i = start; i < text.size(); ++i) {
      unsigned char ch = static_cast<unsigned char>(text[i]);
      bool valid = base == 16
                       ? ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') ||
                          (ch >= 'A' && ch <= 'F'))
                       : (ch >= '0' && ch <= '9');
      if (!valid) {
        return false;
      }
    }
    char* end = nullptr;
    const char* ptr = text.c_str() + start;
    errno = 0;
    unsigned long long raw = std::strtoull(ptr, &end, base);
    if (errno != 0 || end == ptr || *end != '\0') {
      return false;
    }
    parsed = static_cast<uint64_t>(raw);
  } else if (value.IsNumber()) {
    double num = value.As<Napi::Number>().DoubleValue();
    if (!(num > 0.0) || num > 9007199254740991.0) {
      return false;
    }
    parsed = static_cast<uint64_t>(num);
  } else if (value.IsBigInt()) {
    bool lossless = false;
    parsed = value.As<Napi::BigInt>().Uint64Value(&lossless);
    if (!lossless) {
      return false;
    }
  } else {
    return false;
  }
  if (parsed == 0 || parsed > static_cast<uint64_t>(~static_cast<ULONG_PTR>(0))) {
    return false;
  }
  *outMask = static_cast<ULONG_PTR>(parsed);
  return true;
}

bool QueryLogicalProcessorInfo(LOGICAL_PROCESSOR_RELATIONSHIP relationship,
                               std::vector<uint8_t>* outBuffer, DWORD* outError) {
  DWORD required = 0;
  if (GetLogicalProcessorInformationEx(relationship, nullptr, &required)) {
    outBuffer->clear();
    return true;
  }
  DWORD err = GetLastError();
  if (err != ERROR_INSUFFICIENT_BUFFER || required == 0) {
    if (outError != nullptr) {
      *outError = err;
    }
    return false;
  }
  outBuffer->resize(required);
  if (!GetLogicalProcessorInformationEx(
          relationship,
          reinterpret_cast<PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX>(outBuffer->data()),
          &required)) {
    if (outError != nullptr) {
      *outError = GetLastError();
    }
    return false;
  }
  outBuffer->resize(required);
  return true;
}

Napi::Value ThrowWin32(Napi::Env env, const char* syscall, DWORD code) {
  Napi::Error::New(env, std::string(syscall) + " failed with Win32 error " + std::to_string(code))
      .ThrowAsJavaScriptException();
  return env.Undefined();
}

}  // namespace

Napi::Value DetectCpuTopology(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  DWORD err = ERROR_SUCCESS;

  std::vector<uint8_t> groupBuf;
  if (!QueryLogicalProcessorInfo(RelationGroup, &groupBuf, &err)) {
    return ThrowWin32(env, "GetLogicalProcessorInformationEx(RelationGroup)", err);
  }

  std::vector<uint8_t> cacheBuf;
  if (!QueryLogicalProcessorInfo(RelationCache, &cacheBuf, &err)) {
    return ThrowWin32(env, "GetLogicalProcessorInformationEx(RelationCache)", err);
  }

  DWORD_PTR processMask = 0;
  DWORD_PTR systemMask = 0;
  if (!GetProcessAffinityMask(GetCurrentProcess(), &processMask, &systemMask)) {
    return ThrowWin32(env, "GetProcessAffinityMask", GetLastError());
  }

  auto groupsArray = Napi::Array::New(env);
  uint32_t groupCount = 0;
  {
    size_t offset = 0;
    while (offset < groupBuf.size()) {
      auto* entry = reinterpret_cast<const SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX*>(
          groupBuf.data() + offset);
      if (entry->Size == 0 || offset + entry->Size > groupBuf.size()) {
        break;
      }
      if (entry->Relationship == RelationGroup) {
        groupCount += entry->Group.ActiveGroupCount;
        for (WORD i = 0; i < entry->Group.ActiveGroupCount; ++i) {
          const auto& g = entry->Group.GroupInfo[i];
          auto obj = Napi::Object::New(env);
          obj.Set("groupIndex", Napi::Number::New(env, groupsArray.Length()));
          obj.Set("activeProcessorCount", Napi::Number::New(env, g.ActiveProcessorCount));
          obj.Set("activeProcessorMask",
                  Napi::String::New(env, FormatMaskHex(static_cast<ULONG_PTR>(g.ActiveProcessorMask))));
          groupsArray.Set(groupsArray.Length(), obj);
        }
      }
      offset += entry->Size;
    }
  }

  // Deduplicate L3 cache domains by (group, mask).
  std::vector<std::pair<WORD, ULONG_PTR>> seenL3;
  auto l3Array = Napi::Array::New(env);
  {
    size_t offset = 0;
    while (offset < cacheBuf.size()) {
      auto* entry = reinterpret_cast<const SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX*>(
          cacheBuf.data() + offset);
      if (entry->Size == 0 || offset + entry->Size > cacheBuf.size()) {
        break;
      }
      if (entry->Relationship == RelationCache && entry->Cache.Level == 3) {
        WORD group = entry->Cache.GroupMask.Group;
        ULONG_PTR mask = static_cast<ULONG_PTR>(entry->Cache.GroupMask.Mask);
        if (mask != 0) {
          bool duplicate = false;
          for (const auto& item : seenL3) {
            if (item.first == group && item.second == mask) {
              duplicate = true;
              break;
            }
          }
          if (!duplicate) {
            seenL3.emplace_back(group, mask);
            auto obj = Napi::Object::New(env);
            obj.Set("group", Napi::Number::New(env, group));
            obj.Set("mask", Napi::String::New(env, FormatMaskHex(mask)));
            obj.Set("processorCount", Napi::Number::New(env, PopcountMask(mask)));
            l3Array.Set(l3Array.Length(), obj);
          }
        }
      }
      offset += entry->Size;
    }
  }

  DWORD totalLogical = GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
  auto result = Napi::Object::New(env);
  result.Set("groupCount", Napi::Number::New(env, groupCount));
  result.Set("totalLogicalProcessors", Napi::Number::New(env, totalLogical));
  result.Set("processAffinityMask",
             Napi::String::New(env, FormatMaskHex(static_cast<ULONG_PTR>(processMask))));
  result.Set("systemAffinityMask",
             Napi::String::New(env, FormatMaskHex(static_cast<ULONG_PTR>(systemMask))));
  result.Set("groups", groupsArray);
  result.Set("l3Domains", l3Array);
  return result;
}

Napi::Value CreateProcessJob(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  bool killOnClose = true;
  bool allowBreakaway = false;
  bool hasAffinity = false;
  ULONG_PTR affinityMask = 0;
  DWORD activeProcessLimit = 0;

  if (info.Length() >= 1 && info[0].IsObject()) {
    auto opts = info[0].As<Napi::Object>();
    auto killVal = opts.Get("killOnClose");
    if (killVal.IsBoolean()) {
      killOnClose = killVal.As<Napi::Boolean>().Value();
    }
    auto breakVal = opts.Get("allowBreakaway");
    if (breakVal.IsBoolean()) {
      allowBreakaway = breakVal.As<Napi::Boolean>().Value();
    }
    auto affinityVal = opts.Get("affinityMask");
    if (!affinityVal.IsUndefined() && !affinityVal.IsNull()) {
      if (ParseAffinityMask(affinityVal, &affinityMask)) {
        hasAffinity = true;
      }
    }
    auto limitVal = opts.Get("activeProcessLimit");
    if (limitVal.IsNumber()) {
      double num = limitVal.As<Napi::Number>().DoubleValue();
      if (num >= 1.0 && num <= 4294967295.0) {
        activeProcessLimit = static_cast<DWORD>(num);
      }
    }
  }

  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job == nullptr) {
    return ThrowWin32(env, "CreateJobObjectW", GetLastError());
  }

  DWORD baseFlags = 0;
  if (killOnClose) {
    baseFlags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  }
  if (allowBreakaway) {
    baseFlags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
  }
  if (activeProcessLimit > 0) {
    baseFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
  }

  // Apply ONLY base limits before AssignProcessToJobObject. Applying JOB_OBJECT_LIMIT_AFFINITY
  // on an empty job would succeed before nesting is established, then cause AssignProcessToJobObject
  // to fail under a constrained outer job and lose KILL_ON_JOB_CLOSE.
  if (baseFlags != 0) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext{};
    ext.BasicLimitInformation.LimitFlags = baseFlags;
    ext.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &ext, sizeof(ext))) {
      DWORD err = GetLastError();
      CloseHandle(job);
      return ThrowWin32(env, "SetInformationJobObject", err);
    }
  }

  auto* box = new ProcessJobBox{
      kJobHandleMagic, job, baseFlags, activeProcessLimit, hasAffinity, affinityMask};
  auto external = Napi::External<ProcessJobBox>::New(env, box, FinalizeProcessJobBox);
  auto result = Napi::Object::New(env);
  result.Set("handle", external);
  result.Set("affinityApplied", Napi::Boolean::New(env, false));
  result.Set("affinityErrorCode", env.Null());
  return result;
}

Napi::Value AssignProcessToJob(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 2 || !info[1].IsNumber()) {
    Napi::TypeError::New(env, "assignProcessToJob(job, pid, options?) expected")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* box = UnwrapJobBox(info[0]);
  DWORD pid = info[1].As<Napi::Number>().Uint32Value();

  bool hasAffinity = false;
  ULONG_PTR affinityMask = 0;
  if (info.Length() >= 3 && info[2].IsObject()) {
    auto opts = info[2].As<Napi::Object>();
    auto affinityVal = opts.Get("affinityMask");
    if (!affinityVal.IsUndefined() && !affinityVal.IsNull()) {
      hasAffinity = ParseAffinityMask(affinityVal, &affinityMask);
    }
  }

  auto result = Napi::Object::New(env);
  result.Set("affinityScope", "none");
  result.Set("effectiveMask", env.Null());
  if (box == nullptr || box->handle == nullptr || pid == 0) {
    result.Set("assigned", Napi::Boolean::New(env, false));
    result.Set("affinityApplied", Napi::Boolean::New(env, false));
    result.Set("errorCode", Napi::Number::New(env, ERROR_INVALID_HANDLE));
    result.Set("affinityErrorCode", env.Null());
    return result;
  }

  bool wantAffinity = hasAffinity || box->hasPendingAffinity;
  ULONG_PTR targetAffinity = hasAffinity ? affinityMask : box->pendingAffinityMask;

  DWORD desiredAccess = PROCESS_SET_QUOTA | PROCESS_TERMINATE;
  if (wantAffinity) {
    desiredAccess |= PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION;
  }
  HANDLE proc = OpenProcess(desiredAccess, FALSE, pid);
  bool canSetInfo = wantAffinity && proc != nullptr;
  if (proc == nullptr && wantAffinity) {
    proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE, pid);
  }
  if (proc == nullptr) {
    DWORD err = GetLastError();
    result.Set("assigned", Napi::Boolean::New(env, false));
    result.Set("affinityApplied", Napi::Boolean::New(env, false));
    result.Set("errorCode", Napi::Number::New(env, err));
    result.Set("affinityErrorCode", env.Null());
    return result;
  }

  bool assigned = AssignProcessToJobObject(box->handle, proc) != FALSE;
  DWORD assignErr = assigned ? ERROR_SUCCESS : GetLastError();

  bool affinityApplied = false;
  bool jobAffinity = false;
  DWORD affinityErr = ERROR_SUCCESS;
  if (assigned && wantAffinity && targetAffinity != 0) {
    // Now that nested job hierarchy is established, apply JOB_OBJECT_LIMIT_AFFINITY to the job.
    // If an outer job forbids this affinity, KILL_ON_JOB_CLOSE remains intact and we fall back to
    // per-process SetProcessAffinityMask.
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext{};
    ext.BasicLimitInformation.LimitFlags = box->baseFlags | JOB_OBJECT_LIMIT_AFFINITY;
    ext.BasicLimitInformation.ActiveProcessLimit = box->activeProcessLimit;
    ext.BasicLimitInformation.Affinity = targetAffinity;
    if (SetInformationJobObject(box->handle, JobObjectExtendedLimitInformation, &ext,
                                sizeof(ext))) {
      affinityApplied = true;
      jobAffinity = true;
      box->hasPendingAffinity = false;
    } else {
      affinityErr = GetLastError();
      if (canSetInfo && SetProcessAffinityMask(proc, targetAffinity)) {
        affinityApplied = true;
        affinityErr = ERROR_SUCCESS;
      }
    }
  } else if (!assigned && wantAffinity && targetAffinity != 0 && canSetInfo) {
    if (SetProcessAffinityMask(proc, targetAffinity)) {
      affinityApplied = true;
    } else {
      affinityErr = GetLastError();
    }
  }

  if (wantAffinity) {
    DWORD_PTR effective = 0, system = 0;
    if (GetProcessAffinityMask(proc, &effective, &system)) {
      result.Set("effectiveMask", Napi::String::New(env, FormatMaskHex(effective)));
      affinityApplied = affinityApplied && effective == targetAffinity;
    } else {
      affinityErr = GetLastError();
      affinityApplied = false;
    }
    if (affinityApplied) result.Set("affinityScope", jobAffinity ? "job" : "process");
  }
  CloseHandle(proc);
  result.Set("assigned", Napi::Boolean::New(env, assigned));
  result.Set("affinityApplied", Napi::Boolean::New(env, affinityApplied));
  result.Set("errorCode",
             assignErr == ERROR_SUCCESS ? env.Null() : Napi::Number::New(env, assignErr));
  result.Set("affinityErrorCode",
             affinityErr == ERROR_SUCCESS ? env.Null() : Napi::Number::New(env, affinityErr));
  return result;
}

Napi::Value IsProcessInJobJs(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 2 || !info[1].IsNumber()) {
    Napi::TypeError::New(env, "isProcessInJob(job, pid) expected").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* box = UnwrapJobBox(info[0]);
  DWORD pid = info[1].As<Napi::Number>().Uint32Value();
  if (box == nullptr || box->handle == nullptr || pid == 0) {
    return env.Null();
  }
  HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (proc == nullptr) {
    return env.Null();
  }
  BOOL inJob = FALSE;
  BOOL ok = IsProcessInJob(proc, box->handle, &inJob);
  CloseHandle(proc);
  if (!ok) {
    return env.Null();
  }
  return Napi::Boolean::New(env, inJob != FALSE);
}

Napi::Value TerminateProcessJob(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 1) {
    Napi::TypeError::New(env, "terminateProcessJob(job, exitCode?) expected")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* box = UnwrapJobBox(info[0]);
  if (box == nullptr || box->handle == nullptr) {
    return Napi::Boolean::New(env, false);
  }
  UINT exitCode = 1;
  if (info.Length() >= 2 && info[1].IsNumber()) {
    exitCode = info[1].As<Napi::Number>().Uint32Value();
  }
  BOOL terminated = TerminateJobObject(box->handle, exitCode);
  CloseHandle(box->handle);
  box->handle = nullptr;
  return Napi::Boolean::New(env, terminated != FALSE);
}

Napi::Value ReleaseProcessJob(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 1) {
    Napi::TypeError::New(env, "releaseProcessJob(job) expected").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* box = UnwrapJobBox(info[0]);
  if (box == nullptr || box->handle == nullptr) {
    return Napi::Boolean::New(env, true);
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext{};
  if (!QueryInformationJobObject(box->handle, JobObjectExtendedLimitInformation, &ext, sizeof(ext),
                                 nullptr)) {
    return Napi::Boolean::New(env, false);
  }
  if ((ext.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) != 0) {
    ext.BasicLimitInformation.LimitFlags &= ~JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(box->handle, JobObjectExtendedLimitInformation, &ext,
                                 sizeof(ext))) {
      return Napi::Boolean::New(env, false);
    }
  }
  CloseHandle(box->handle);
  box->handle = nullptr;
  return Napi::Boolean::New(env, true);
}

Napi::Value CloseProcessJob(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 1) {
    Napi::TypeError::New(env, "closeProcessJob(job) expected").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* box = UnwrapJobBox(info[0]);
  if (box == nullptr || box->handle == nullptr) {
    return Napi::Boolean::New(env, false);
  }
  BOOL closed = CloseHandle(box->handle);
  box->handle = nullptr;
  return Napi::Boolean::New(env, closed != FALSE);
}

Napi::Value ListProcessJobPids(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 1) {
    Napi::TypeError::New(env, "listProcessJobPids(job) expected").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* box = UnwrapJobBox(info[0]);
  if (box == nullptr || box->handle == nullptr) {
    return env.Null();
  }
  size_t capacity = 32;
  for (int attempt = 0; attempt < 6; ++attempt) {
    size_t byteLen =
        sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + (capacity - 1) * sizeof(ULONG_PTR);
    std::vector<uint8_t> buffer(byteLen, 0);
    auto* list = reinterpret_cast<PJOBOBJECT_BASIC_PROCESS_ID_LIST>(buffer.data());
    DWORD returned = 0;
    if (QueryInformationJobObject(box->handle, JobObjectBasicProcessIdList, list,
                                  static_cast<DWORD>(byteLen), &returned)) {
      DWORD count = list->NumberOfProcessIdsInList;
      if (count > capacity) {
        count = static_cast<DWORD>(capacity);
      }
      auto pids = Napi::Array::New(env, count);
      for (DWORD i = 0; i < count; ++i) {
        pids.Set(i, Napi::Number::New(env, static_cast<double>(list->ProcessIdList[i])));
      }
      return pids;
    }
    if (GetLastError() == ERROR_MORE_DATA) {
      size_t needed = list->NumberOfAssignedProcesses;
      capacity = needed > capacity * 2 ? needed : capacity * 2;
      if (capacity > 65536) {
        capacity = 65536;
      }
      continue;
    }
    return env.Null();
  }
  return env.Null();
}

Napi::Value GetProcessAffinityMaskJs(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  HANDLE proc = nullptr;
  bool owned = false;
  if (info.Length() == 0 || info[0].IsUndefined() || info[0].IsNull()) {
    proc = GetCurrentProcess();
  } else if (info[0].IsNumber()) {
    DWORD pid = info[0].As<Napi::Number>().Uint32Value();
    if (pid == 0) {
      proc = GetCurrentProcess();
    } else {
      proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
      if (proc == nullptr) {
        return env.Null();
      }
      owned = true;
    }
  } else {
    Napi::TypeError::New(env, "getProcessAffinityMask(pid?: number) expected")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  DWORD_PTR processMask = 0;
  DWORD_PTR systemMask = 0;
  BOOL ok = GetProcessAffinityMask(proc, &processMask, &systemMask);
  if (owned) {
    CloseHandle(proc);
  }
  if (!ok) {
    return env.Null();
  }
  auto result = Napi::Object::New(env);
  result.Set("processMask",
             Napi::String::New(env, FormatMaskHex(static_cast<ULONG_PTR>(processMask))));
  result.Set("systemMask",
             Napi::String::New(env, FormatMaskHex(static_cast<ULONG_PTR>(systemMask))));
  return result;
}

Napi::Value SetProcessAffinityMaskJs(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber()) {
    Napi::TypeError::New(env, "setProcessAffinityMask(pid: number, mask: string) expected")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  DWORD pid = info[0].As<Napi::Number>().Uint32Value();
  ULONG_PTR mask = 0;
  auto result = Napi::Object::New(env);
  if (pid == 0 || !ParseAffinityMask(info[1], &mask)) {
    result.Set("ok", Napi::Boolean::New(env, false));
    result.Set("errorCode", Napi::Number::New(env, ERROR_INVALID_PARAMETER));
    return result;
  }
  HANDLE proc = OpenProcess(PROCESS_SET_INFORMATION, FALSE, pid);
  if (proc == nullptr) {
    result.Set("ok", Napi::Boolean::New(env, false));
    result.Set("errorCode", Napi::Number::New(env, GetLastError()));
    return result;
  }
  BOOL ok = SetProcessAffinityMask(proc, mask);
  DWORD err = ok ? ERROR_SUCCESS : GetLastError();
  CloseHandle(proc);
  result.Set("ok", Napi::Boolean::New(env, ok != FALSE));
  result.Set("errorCode", err == ERROR_SUCCESS ? env.Null() : Napi::Number::New(env, err));
  return result;
}
