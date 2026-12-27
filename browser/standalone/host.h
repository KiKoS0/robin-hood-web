#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
extern uint32_t guest_error;
uint32_t guest_alloc(uint32_t size);
uint32_t guest_size(uint32_t address);
void guest_free(uint32_t address);
uint32_t guest_ticks(void);
void guest_exit(uint32_t code) __attribute__((noreturn));
void guest_callback(uint32_t pc,uint32_t *args,unsigned count);
int kernel_call(const char *,uint32_t *,uint32_t *);
int locale_call(const char *,uint32_t *,uint32_t *);
int files_call(const char *,uint32_t *,uint32_t *);
int media_call(const char *,uint32_t *,uint32_t *);
int input_call(const char *,uint32_t *,uint32_t *);
int graphics_call(const char *,uint32_t *,uint32_t *);
int input_method(uint32_t,uint32_t *,uint32_t *);
int graphics_method(uint32_t,uint32_t *,uint32_t *);
#ifdef __cplusplus
}
#endif
