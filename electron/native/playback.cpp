#define MA_NO_DECODING
#define MA_NO_ENCODING
#define MA_NO_WAV
#define MA_NO_FLAC
#define MA_NO_MP3
#define MA_NO_RESOURCE_MANAGER
#define MA_NO_NODE_GRAPH
#define MA_NO_ENGINE
#define MA_NO_GENERATION
#define MINIAUDIO_IMPLEMENTATION
#include "miniaudio.h"

#include <napi.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

uint16_t read16(const uint8_t* p) {
  return uint16_t(p[0]) | (uint16_t(p[1]) << 8);
}

uint32_t read32(const uint8_t* p) {
  return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}

struct Pcm {
  std::string path;
  std::vector<int16_t> samples;
  uint32_t rate = 0;
  uint16_t channels = 0;
};

Pcm loadPcm(const std::string& path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) throw std::runtime_error("file not found");
  uint8_t head[12];
  in.read(reinterpret_cast<char*>(head), 12);
  if (!in || std::string(reinterpret_cast<char*>(head), 4) != "RIFF" ||
      std::string(reinterpret_cast<char*>(head + 8), 4) != "WAVE") {
    throw std::runtime_error("not a wav file");
  }

  uint32_t rate = 0;
  uint16_t channels = 0;
  uint16_t bits = 0;
  std::streamoff dataOffset = 0;
  uint32_t dataBytes = 0;
  while (in) {
    uint8_t chunk[8];
    in.read(reinterpret_cast<char*>(chunk), 8);
    if (!in) break;
    const std::string id(reinterpret_cast<char*>(chunk), 4);
    const uint32_t size = read32(chunk + 4);
    if (id == "fmt ") {
      std::vector<uint8_t> fmt(size);
      in.read(reinterpret_cast<char*>(fmt.data()), size);
      if (!in || size < 16) throw std::runtime_error("wav header incomplete");
      channels = read16(fmt.data() + 2);
      rate = read32(fmt.data() + 4);
      bits = read16(fmt.data() + 14);
    } else if (id == "data") {
      dataOffset = in.tellg();
      dataBytes = size;
      in.seekg(size, std::ios::cur);
    } else {
      in.seekg(size, std::ios::cur);
    }
    if (size % 2) in.seekg(1, std::ios::cur);
  }
  if (!rate || !channels || bits != 16 || !dataBytes) throw std::runtime_error("unsupported wav");

  Pcm pcm;
  pcm.path = path;
  pcm.rate = rate;
  pcm.channels = channels;
  pcm.samples.resize(dataBytes / 2);
  in.clear();
  in.seekg(dataOffset);
  in.read(reinterpret_cast<char*>(pcm.samples.data()), static_cast<std::streamsize>(pcm.samples.size() * 2));
  if (in.gcount() != static_cast<std::streamsize>(pcm.samples.size() * 2)) throw std::runtime_error("truncated wav");
  return pcm;
}

struct Player {
  std::mutex mu;
  std::shared_ptr<Pcm> current;
  std::shared_ptr<Pcm> staged;
  size_t cursor = 0;
  bool playing = false;
  uint64_t generation = 0;
  uint64_t startMs = 0;
  std::chrono::steady_clock::time_point startedAt;
  ma_device device{};
  bool deviceReady = false;
  uint32_t deviceRate = 0;
  uint16_t deviceChannels = 0;
  Napi::ThreadSafeFunction onTick;
  Napi::ThreadSafeFunction onEnded;
  std::atomic<bool> callbacks{false};
  std::atomic<bool> alive{true};

  Player() {
    std::thread([this] { run(); }).detach();
  }

  void stop() {
    {
      std::lock_guard<std::mutex> lock(mu);
      playing = false;
      generation += 1;
    }
    if (deviceReady) ma_device_stop(&device);
  }

  void preload(const std::string& path) {
    {
      std::lock_guard<std::mutex> lock(mu);
      if ((current && current->path == path) || (staged && staged->path == path)) return;
    }
    auto loaded = std::make_shared<Pcm>(loadPcm(path));
    std::lock_guard<std::mutex> lock(mu);
    if (playing && current && current->path != path) staged = std::move(loaded);
    else current = std::move(loaded);
  }

  void start(const std::string& path, uint64_t offsetMs) {
    stop();
    std::shared_ptr<Pcm> next;
    {
      std::lock_guard<std::mutex> lock(mu);
      if (staged && staged->path == path) current = staged;
      if (current && current->path == path) next = current;
    }
    if (!next) next = std::make_shared<Pcm>(loadPcm(path));
    if (!next->rate || !next->channels) throw std::runtime_error("unsupported wav");

    {
      std::lock_guard<std::mutex> lock(mu);
      current = next;
      const uint64_t offset = std::min<uint64_t>(current->samples.size(), offsetMs * current->rate / 1000);
      cursor = static_cast<size_t>(offset);
      startMs = offsetMs;
      startedAt = std::chrono::steady_clock::now();
      generation += 1;
      playing = true;
    }

    try {
      ensureDevice(next->rate, next->channels);
      if (ma_device_start(&device) != MA_SUCCESS) throw std::runtime_error("audio device");
    } catch (...) {
      std::lock_guard<std::mutex> lock(mu);
      playing = false;
      throw;
    }
  }

  void ensureDevice(uint32_t rate, uint16_t channels) {
    if (deviceReady && deviceRate == rate && deviceChannels == channels) return;
    if (deviceReady) {
      ma_device_uninit(&device);
      deviceReady = false;
    }
    ma_device_config config = ma_device_config_init(ma_device_type_playback);
    config.playback.format = ma_format_s16;
    config.playback.channels = channels;
    config.sampleRate = rate;
    config.dataCallback = onData;
    config.pUserData = this;
    if (ma_device_init(nullptr, &config, &device) != MA_SUCCESS) throw std::runtime_error("audio device");
    deviceReady = true;
    deviceRate = rate;
    deviceChannels = channels;
  }

  static void onData(ma_device* device, void* output, const void*, ma_uint32 frameCount) {
    auto* self = static_cast<Player*>(device->pUserData);
    auto* dst = static_cast<int16_t*>(output);
    std::lock_guard<std::mutex> lock(self->mu);
    const uint32_t channels = self->current ? self->current->channels : self->deviceChannels;
    if (!channels) return;
    size_t frames = 0;
    if (self->playing && self->current) {
      const size_t left = self->current->samples.size() - self->cursor;
      frames = std::min<size_t>(frameCount, left / channels);
      if (frames) {
        std::memcpy(dst, self->current->samples.data() + self->cursor, frames * channels * sizeof(int16_t));
        self->cursor += frames * channels;
      }
    }
    if (frames < frameCount) {
      std::memset(dst + frames * channels, 0, (frameCount - frames) * channels * sizeof(int16_t));
    }
  }

  void run() {
    while (alive.load()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
      bool ended = false;
      bool tick = false;
      double ms = 0;
      uint64_t gen = 0;
      {
        std::lock_guard<std::mutex> lock(mu);
        if (!playing || !current) continue;
        gen = generation;
        if (cursor >= current->samples.size()) {
          playing = false;
          ended = true;
        } else {
          const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now() - startedAt);
          ms = static_cast<double>(startMs + static_cast<uint64_t>(elapsed.count()));
          tick = true;
        }
      }
      if (!callbacks.load()) continue;
      if (ended) {
        bool current = false;
        {
          std::lock_guard<std::mutex> lock(mu);
          current = generation == gen;
        }
        if (current) emitEnded();
      } else if (tick) {
        emitTick(ms);
      }
    }
  }

  void emitTick(double ms) {
    auto* value = new double(ms);
    if (onTick.NonBlockingCall(value, [](Napi::Env env, Napi::Function cb, double* data) {
          if (env && cb) cb.Call({Napi::Number::New(env, *data)});
          delete data;
        }) != napi_ok) {
      delete value;
    }
  }

  void emitEnded() {
    onEnded.NonBlockingCall([](Napi::Env env, Napi::Function cb) {
      if (env && cb) cb.Call({});
    });
  }
};

Player& player() {
  static Player instance;
  return instance;
}

Napi::Value preload(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) throw Napi::TypeError::New(env, "preload(path)");
  try {
    player().preload(info[0].As<Napi::String>());
  } catch (const std::runtime_error& err) {
    throw Napi::Error::New(env, err.what());
  }
  return env.Undefined();
}

Napi::Value start(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
    throw Napi::TypeError::New(env, "start(path, startMs)");
  }
  try {
    const double offset = info[1].As<Napi::Number>().DoubleValue();
    player().start(info[0].As<Napi::String>(), offset > 0 ? static_cast<uint64_t>(offset) : 0);
  } catch (const std::runtime_error& err) {
    throw Napi::Error::New(env, err.what());
  }
  return env.Undefined();
}

Napi::Value stop(const Napi::CallbackInfo& info) {
  player().stop();
  return info.Env().Undefined();
}

Napi::Value setCallbacks(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsFunction() || !info[1].IsFunction()) {
    throw Napi::TypeError::New(env, "setCallbacks(tick, ended)");
  }
  auto& audio = player();
  if (audio.callbacks.load()) return env.Undefined();
  audio.onTick = Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "playback-tick", 0, 1);
  audio.onEnded = Napi::ThreadSafeFunction::New(env, info[1].As<Napi::Function>(), "playback-ended", 0, 1);
  audio.callbacks.store(true);
  return env.Undefined();
}

}  // namespace

void registerPlayback(Napi::Env env, Napi::Object exports) {
  exports.Set("preload", Napi::Function::New(env, preload));
  exports.Set("start", Napi::Function::New(env, start));
  exports.Set("stop", Napi::Function::New(env, stop));
  exports.Set("setCallbacks", Napi::Function::New(env, setCallbacks));
}
