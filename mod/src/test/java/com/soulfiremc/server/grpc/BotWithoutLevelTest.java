/*
 * SoulFire
 * Copyright (C) 2026  AlexProgrammerDE
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
package com.soulfiremc.server.grpc;

import com.soulfiremc.grpc.generated.BotInfoRequest;
import com.soulfiremc.grpc.generated.BotInfoResponse;
import com.soulfiremc.grpc.generated.BotInventoryStateRequest;
import com.soulfiremc.grpc.generated.BotStatus;
import com.soulfiremc.mod.access.IDialogScreen;
import com.soulfiremc.server.BotStateManager;
import com.soulfiremc.server.InstanceManager;
import com.soulfiremc.server.SoulFireScheduler;
import com.soulfiremc.server.SoulFireServer;
import com.soulfiremc.server.account.MinecraftAccount;
import com.soulfiremc.server.bot.BotConnection;
import com.soulfiremc.server.bot.ControlState;
import com.soulfiremc.server.settings.lib.InstanceSettingsDelegate;
import com.soulfiremc.server.user.SoulFireUser;
import com.soulfiremc.test.utils.TestBootstrap;
import io.grpc.Context;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.stub.StreamObserver;
import net.minecraft.client.Minecraft;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.Holder;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.server.dialog.ActionButton;
import net.minecraft.server.dialog.CommonButtonData;
import net.minecraft.server.dialog.CommonDialogData;
import net.minecraft.server.dialog.DialogAction;
import net.minecraft.server.dialog.NoticeDialog;
import net.minecraft.server.dialog.action.StaticAction;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/// A connected bot has no level while it logs in or is in the configuration phase.
final class BotWithoutLevelTest {
  private final UUID instanceId = UUID.randomUUID();
  private final UUID botId = UUID.randomUUID();
  private final SoulFireServer server = mock();
  private final BotServiceImpl service = new BotServiceImpl(server);
  private final Context context = Context.current().withValue(ServerRPCConstants.USER_CONTEXT_KEY, mock(SoulFireUser.class));
  private final Minecraft minecraft = mock();
  private final BotConnection bot = mock();

  @BeforeAll
  static void bootstrap() {
    TestBootstrap.bootstrapForTest();
  }

  private void connectBotWithoutLevel() {
    minecraft.player = mock(LocalPlayer.class);
    minecraft.level = null;
    when(bot.minecraft()).thenReturn(minecraft);
    when(bot.runnableWrapper()).thenReturn((SoulFireScheduler.RunnableWrapper) runnable -> runnable);
    when(bot.controlState()).thenReturn(mock(ControlState.class));
    when(bot.proxy()).thenReturn(null);
    var instance = mock(InstanceManager.class);
    when(instance.botConnections()).thenReturn(Map.of(botId, bot));
    var settings = mock(InstanceSettingsDelegate.class);
    when(settings.accounts()).thenReturn(Map.of(botId, mock(MinecraftAccount.class)));
    when(instance.settingsSource()).thenReturn(settings);
    var stateManager = mock(BotStateManager.class);
    when(stateManager.status(botId)).thenReturn(BotStatus.getDefaultInstance());
    when(instance.botStateManager()).thenReturn(stateManager);
    when(server.getInstance(instanceId)).thenReturn(Optional.of(instance));
  }

  @Test
  void inventoryStateFailsFastWithoutQueueingGameThreadWork() {
    connectBotWithoutLevel();
    var request = BotInventoryStateRequest.newBuilder()
      .setInstanceId(instanceId.toString())
      .setBotId(botId.toString())
      .build();

    var error = assertThrows(StatusRuntimeException.class,
      () -> context.run(() -> service.getInventoryState(request, mock())));

    assertEquals(Status.Code.FAILED_PRECONDITION, error.getStatus().getCode());
    assertEquals("Bot level is not available", error.getStatus().getDescription());
    verify(minecraft, never()).execute(any(Runnable.class));
  }

  @Test
  void botInfoOmitsLiveStateInsteadOfFailing() {
    connectBotWithoutLevel();
    var responses = new ArrayList<BotInfoResponse>();
    var request = BotInfoRequest.newBuilder()
      .setInstanceId(instanceId.toString())
      .setBotId(botId.toString())
      .build();

    context.run(() -> service.getBotInfo(request, collecting(responses)));

    assertEquals(1, responses.size());
    assertFalse(responses.getFirst().hasLiveState());
  }

  @Test
  void configurationPhaseDialogDescribesActionsWithoutALevel() {
    var button = new ActionButton(
      new CommonButtonData(Component.literal("Accept"), 150),
      Optional.of(new StaticAction(new ClickEvent.RunCommand("accept"))));
    var dialog = new NoticeDialog(
      new CommonDialogData(Component.literal("Rules"), Optional.empty(), true, false, DialogAction.CLOSE, List.of(), List.of()),
      button);
    var screen = mock(IDialogScreen.class);
    when(screen.soulfire$getScreenId()).thenReturn("screen");
    when(screen.soulfire$getInputs()).thenReturn(Map.of());
    when(screen.soulfire$getActions()).thenReturn(List.of(button));

    var described = DialogStateMapper.describe(Holder.direct(dialog), screen, null);

    assertEquals("Rules", described.getTitle());
    assertEquals("accept", described.getActions(0).getAction().getRunCommand().getCommand());
  }

  private static <T> StreamObserver<T> collecting(List<T> values) {
    return new StreamObserver<>() {
      @Override
      public void onNext(T value) {
        values.add(value);
      }

      @Override
      public void onError(Throwable error) {
        throw new AssertionError(error);
      }

      @Override
      public void onCompleted() {
      }
    };
  }
}
