/**
 * napi_bridge.cpp · 星便签 StellaJot 鸿蒙原生 N-API 胶水层（libstellajot_core.so）。
 *
 * 将纯 Rust 静态库 `libstellajot_ohos_napi.a` 的 C ABI 暴露为标准 HarmonyOS ArkTS N-API 模块：
 * - `invokeCoreAsync` 使用 `napi_create_async_work` 在后台工作线程执行 SQLite/加解密，不阻塞 UI 主线程；
 * - `subscribeCoreEvents` 使用 `napi_create_threadsafe_function` 安全将 Rust 领域事件投递到 ArkTS 线程；
 * - `readMediaBlob` 直接创建 `ArrayBuffer` 零 Base64 回传图片/音频字节流。
 */

#include <napi/native_api.h>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>

extern "C" {
struct OhosMediaBlobFfi {
  bool ok;
  char *mime_type;
  uint8_t *data;
  size_t data_len;
  size_t data_cap;
  char *error_json;
};

char *stellajot_ohos_init(const char *files_dir, const char *cache_dir, const char *platform_tag);
char *stellajot_ohos_invoke(const char *cmd, const char *args_json);
bool stellajot_ohos_is_initialized();
char *stellajot_ohos_issue_vault_media_token();
bool stellajot_ohos_lock_vault();
void stellajot_ohos_shutdown();
void stellajot_ohos_free_string(char *ptr);
void stellajot_ohos_subscribe_events(void (*cb)(const char *event_json));
OhosMediaBlobFfi *stellajot_ohos_read_media_blob(
    const char *scope,
    const char *attachment_id,
    bool prefer_original,
    const char *session_token);
void stellajot_ohos_free_media_blob(OhosMediaBlobFfi *ptr);
}

namespace {

std::string ReadStringArg(napi_env env, napi_value val) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) {
    return "";
  }
  std::string out(len, '\0');
  size_t copied = 0;
  napi_get_value_string_utf8(env, val, out.data(), len + 1, &copied);
  out.resize(copied);
  return out;
}

std::string TakeRustString(char *ptr) {
  if (!ptr) return "";
  std::string out(ptr);
  stellajot_ohos_free_string(ptr);
  return out;
}

// ---------------------------------------------------------------- Threadsafe event callback

std::mutex g_event_mu;
napi_threadsafe_function g_event_tsfn = nullptr;

void CallJsEventCallback(napi_env env, napi_value js_cb, void * /*context*/, void *data) {
  auto *payload = static_cast<std::string *>(data);
  if (env != nullptr && js_cb != nullptr && payload != nullptr) {
    napi_value arg = nullptr;
    napi_create_string_utf8(env, payload->c_str(), payload->size(), &arg);
    napi_value global = nullptr;
    napi_get_global(env, &global);
    napi_value result = nullptr;
    napi_call_function(env, global, js_cb, 1, &arg, &result);
  }
  delete payload;
}

extern "C" void OnRustEventBridge(const char *event_json) {
  if (!event_json) return;
  std::lock_guard<std::mutex> lock(g_event_mu);
  if (!g_event_tsfn) return;
  auto *copy = new std::string(event_json);
  if (napi_call_threadsafe_function(g_event_tsfn, copy, napi_tsfn_nonblocking) != napi_ok) {
    delete copy;
  }
}

// ---------------------------------------------------------------- Async work for invokeCoreAsync

struct InvokeWorkData {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  std::string cmd;
  std::string args_json;
  std::string response_envelope;
};

void ExecuteInvokeWork(napi_env /*env*/, void *raw) {
  auto *d = static_cast<InvokeWorkData *>(raw);
  d->response_envelope = TakeRustString(stellajot_ohos_invoke(d->cmd.c_str(), d->args_json.c_str()));
}

void CompleteInvokeWork(napi_env env, napi_status status, void *raw) {
  auto *d = static_cast<InvokeWorkData *>(raw);
  if (status != napi_ok) {
    napi_value err = nullptr;
    napi_create_string_utf8(env, "Async core invoke cancelled", NAPI_AUTO_LENGTH, &err);
    napi_reject_deferred(env, d->deferred, err);
  } else {
    // 响应信封格式：`{"ok":true,"data":<json>}` 或 `{"ok":false,"error":<json>}`
    constexpr const char *kOkPrefix = "{\"ok\":true,\"data\":";
    if (d->response_envelope.rfind(kOkPrefix, 0) == 0 && d->response_envelope.size() > std::strlen(kOkPrefix)) {
      std::string data_json = d->response_envelope.substr(
          std::strlen(kOkPrefix),
          d->response_envelope.size() - std::strlen(kOkPrefix) - 1);
      napi_value val = nullptr;
      napi_create_string_utf8(env, data_json.c_str(), data_json.size(), &val);
      napi_resolve_deferred(env, d->deferred, val);
    } else {
      constexpr const char *kErrPrefix = "{\"ok\":false,\"error\":";
      std::string err_json = d->response_envelope;
      if (err_json.rfind(kErrPrefix, 0) == 0 && err_json.size() > std::strlen(kErrPrefix)) {
        err_json = err_json.substr(
            std::strlen(kErrPrefix),
            err_json.size() - std::strlen(kErrPrefix) - 1);
      }
      napi_value err_val = nullptr;
      napi_create_string_utf8(env, err_json.c_str(), err_json.size(), &err_val);
      napi_reject_deferred(env, d->deferred, err_val);
    }
  }
  napi_delete_async_work(env, d->work);
  delete d;
}

// ---------------------------------------------------------------- N-API Exports

napi_value NapiInitCore(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3] = {nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    napi_throw_error(env, "VALIDATION_ERROR", "initCore requires filesDir");
    return nullptr;
  }
  std::string files_dir = ReadStringArg(env, args[0]);
  std::string cache_dir = argc >= 2 ? ReadStringArg(env, args[1]) : "";
  std::string platform_tag = argc >= 3 ? ReadStringArg(env, args[2]) : "harmonyos-mobile";
  std::string res = TakeRustString(
      stellajot_ohos_init(files_dir.c_str(), cache_dir.c_str(), platform_tag.c_str()));
  if (res.find("\"ok\":true") == std::string::npos) {
    napi_throw_error(env, "INIT_FAILED", res.c_str());
    return nullptr;
  }
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

napi_value NapiInvokeCoreAsync(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    napi_throw_error(env, "VALIDATION_ERROR", "invokeCoreAsync requires cmd");
    return nullptr;
  }

  auto *data = new InvokeWorkData();
  data->cmd = ReadStringArg(env, args[0]);
  data->args_json = argc >= 2 ? ReadStringArg(env, args[1]) : "{}";

  napi_value promise = nullptr;
  napi_create_promise(env, &data->deferred, &promise);

  napi_value resource_name = nullptr;
  napi_create_string_utf8(env, "StellaJotCoreInvoke", NAPI_AUTO_LENGTH, &resource_name);
  napi_create_async_work(
      env,
      nullptr,
      resource_name,
      ExecuteInvokeWork,
      CompleteInvokeWork,
      data,
      &data->work);
  napi_queue_async_work(env, data->work);
  return promise;
}

napi_value NapiIsCoreInitialized(napi_env env, napi_callback_info /*info*/) {
  napi_value out = nullptr;
  napi_get_boolean(env, stellajot_ohos_is_initialized(), &out);
  return out;
}

napi_value NapiSubscribeCoreEvents(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    napi_throw_error(env, "VALIDATION_ERROR", "subscribeCoreEvents requires callback");
    return nullptr;
  }

  napi_value name = nullptr;
  napi_create_string_utf8(env, "StellaJotCoreEvents", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function tsfn = nullptr;
  napi_create_threadsafe_function(
      env,
      args[0],
      nullptr,
      name,
      0,
      1,
      nullptr,
      nullptr,
      nullptr,
      CallJsEventCallback,
      &tsfn);

  {
    std::lock_guard<std::mutex> lock(g_event_mu);
    if (g_event_tsfn) {
      napi_release_threadsafe_function(g_event_tsfn, napi_tsfn_abort);
    }
    g_event_tsfn = tsfn;
  }
  stellajot_ohos_subscribe_events(OnRustEventBridge);

  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

napi_value NapiReadMediaBlob(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4] = {nullptr, nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) {
    napi_throw_error(env, "VALIDATION_ERROR", "readMediaBlob requires scope and attachmentId");
    return nullptr;
  }
  std::string scope = ReadStringArg(env, args[0]);
  std::string att_id = ReadStringArg(env, args[1]);
  bool prefer_original = false;
  if (argc >= 3) {
    napi_get_value_bool(env, args[2], &prefer_original);
  }
  std::string token = argc >= 4 ? ReadStringArg(env, args[3]) : "";

  OhosMediaBlobFfi *blob = stellajot_ohos_read_media_blob(
      scope.c_str(), att_id.c_str(), prefer_original, token.c_str());
  if (!blob || !blob->ok) {
    std::string err = (blob && blob->error_json) ? blob->error_json : "Failed to read media blob";
    if (blob) stellajot_ohos_free_media_blob(blob);
    napi_throw_error(env, "MEDIA_ERROR", err.c_str());
    return nullptr;
  }

  napi_value result = nullptr;
  napi_create_object(env, &result);

  napi_value mime_val = nullptr;
  const char *mime = blob->mime_type ? blob->mime_type : "application/octet-stream";
  napi_create_string_utf8(env, mime, NAPI_AUTO_LENGTH, &mime_val);
  napi_set_named_property(env, result, "mimeType", mime_val);

  void *ab_data = nullptr;
  napi_value ab_val = nullptr;
  napi_create_arraybuffer(env, blob->data_len, &ab_data, &ab_val);
  if (blob->data_len > 0 && ab_data != nullptr && blob->data != nullptr) {
    std::memcpy(ab_data, blob->data, blob->data_len);
  }
  napi_set_named_property(env, result, "bytes", ab_val);

  stellajot_ohos_free_media_blob(blob);
  return result;
}

napi_value NapiIssueVaultMediaToken(napi_env env, napi_callback_info /*info*/) {
  std::string res = TakeRustString(stellajot_ohos_issue_vault_media_token());
  constexpr const char *kOkPrefix = "{\"ok\":true,\"data\":\"";
  if (res.rfind(kOkPrefix, 0) == 0 && res.size() > std::strlen(kOkPrefix) + 2) {
    std::string token = res.substr(
        std::strlen(kOkPrefix),
        res.size() - std::strlen(kOkPrefix) - 2);
    napi_value out = nullptr;
    napi_create_string_utf8(env, token.c_str(), token.size(), &out);
    return out;
  }
  napi_throw_error(env, "VAULT_LOCKED", res.c_str());
  return nullptr;
}

napi_value NapiLockVaultImmediate(napi_env env, napi_callback_info /*info*/) {
  stellajot_ohos_lock_vault();
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

napi_value NapiShutdownCore(napi_env env, napi_callback_info /*info*/) {
  stellajot_ohos_shutdown();
  {
    std::lock_guard<std::mutex> lock(g_event_mu);
    if (g_event_tsfn) {
      napi_release_threadsafe_function(g_event_tsfn, napi_tsfn_release);
      g_event_tsfn = nullptr;
    }
  }
  napi_value undef = nullptr;
  napi_get_undefined(env, &undef);
  return undef;
}

napi_value InitModule(napi_env env, napi_value exports) {
  napi_property_descriptor desc[] = {
      {"initCore", nullptr, NapiInitCore, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"invokeCoreAsync", nullptr, NapiInvokeCoreAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"isCoreInitialized", nullptr, NapiIsCoreInitialized, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"subscribeCoreEvents", nullptr, NapiSubscribeCoreEvents, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readMediaBlob", nullptr, NapiReadMediaBlob, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"issueVaultMediaToken", nullptr, NapiIssueVaultMediaToken, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"lockVaultImmediate", nullptr, NapiLockVaultImmediate, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"shutdownCore", nullptr, NapiShutdownCore, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
  return exports;
}

napi_module g_module = {
    1,
    0,
    nullptr,
    InitModule,
    "stellajot_core",
    nullptr,
    {0},
};

}  // namespace

extern "C" __attribute__((constructor)) void RegisterStellaJotCoreModule(void) {
  napi_module_register(&g_module);
}
